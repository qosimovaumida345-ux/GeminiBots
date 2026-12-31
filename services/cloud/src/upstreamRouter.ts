import { resolveCloudflareImageConfig } from './imageGen.js';
import type { DbAdapter } from './db.js';
import {
  VERTEX_EXPRESS_FALLBACK_MODELS, DEEPDIVE_FLASH, missingFlash,
  buildGeminiGenerateContentUrl,
  createVertexSseToOpenAiResponse,
  geminiGenerateContentToOpenAiJson,
  isVertexExpressKey,
  openAiChatBodyToGeminiGenerateContent,
  resolveGeminiThinkingConfig,
} from './vertexExpress.js';
import {
  type ApiKeyPool,
  cerebrasKeyPool,
  geminiKeyPool,
  getCerebrasApiKeys,
  getGeminiApiKeys,
  getGroqApiKeys,
  getMistralApiKeys,
  getNimApiKeys,
  getSambaNovaApiKeys,
  groqKeyPool,
  mistralKeyPool,
  nimKeyPool,
  sambanovaKeyPool,
  parseRateLimitDelayFromBodyMs,
  parseRateLimitDelayMs,
  parseResetDurationMs,
  parseRetryAfterHeaderMs,
  redactSecretValues,
} from './keyPool.js';
import {
  applySafeSamplingDefaults,
  buildNimUpstreamPayload,
  GEMINI_4_NIM_MODEL_MAP,
  GLM_FLASH_MIN_OUTPUT_TOKENS,
  NIM_FAILOVER_CHAIN,
  NIM_VISION_CAPABLE_MODELS,
  NIM_VISION_FALLBACK_MODEL,
  resolveNimFallbackModels,
  resolveNimUpstreamModel,
  type StudioReasoningEffort,
} from './nim.js';

export type UpstreamProviderId =
  | 'nvidia_nim'
  | 'gemini_free'
  | 'cloudflare_ai'
  | 'groq_free'
  | 'cerebras_free'
  | 'sambanova_free'
  | 'mistral_free'
  | 'zai_free'
  | 'opencode';
export type PublicProviderTier = 'tier2-relay' | 'tier3-core';

export const ALL_UPSTREAM_PROVIDERS: UpstreamProviderId[] = [
  'nvidia_nim',
  'gemini_free',
  'cloudflare_ai',
  'zai_free',
  'groq_free',
  'cerebras_free',
  'sambanova_free',
  'mistral_free',
  'opencode',
];

export const DEFAULT_PROVIDER_RPM_LIMITS: Record<UpstreamProviderId, number> = {
  nvidia_nim: 36,
  gemini_free: 60,
  cloudflare_ai: 300,
  zai_free: 60,
  groq_free: 30,
  cerebras_free: 120,
  sambanova_free: 20,
  mistral_free: 30,
  opencode: 120,
};

export const REMOVED_PROVIDER_MODELS = new Set<string>([
  'zai-org/GLM-5.3',
  'deepseek-ai/DeepSeek-V4.1-Flash',
  'Qwen/Qwen3.8-Flash',
  'zai-org/GLM-5.3-Flash',
  // Retired v1.5.1 NIM IDs purged from persisted admin routing overrides on boot
  'stepfun-ai/step-5-preview',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'poolside/laguna-xs-2.1',
  'minimaxai/minimax-m3.1-flash',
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
  key_count?: number;
  healthy_key_count?: number;
}

const PROVIDER_PUBLIC_TIER: Record<UpstreamProviderId, PublicProviderTier> = {
  nvidia_nim: 'tier3-core',
  gemini_free: 'tier2-relay',
  cloudflare_ai: 'tier2-relay',
  zai_free: 'tier2-relay',
  groq_free: 'tier2-relay',
  cerebras_free: 'tier2-relay',
  sambanova_free: 'tier2-relay',
  mistral_free: 'tier2-relay',
  opencode: 'tier2-relay',
};

export const GEMINI_FREE_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
] as const;
export const GEMINI_FREE_VISION_MODELS = [...GEMINI_FREE_MODELS] as const;

export const CLOUDFLARE_AI_DEFAULT_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const CLOUDFLARE_AI_FALLBACK_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
export const CLOUDFLARE_AI_MODELS = [
  CLOUDFLARE_AI_DEFAULT_MODEL,
  CLOUDFLARE_AI_FALLBACK_MODEL,
] as const;
export const CLOUDFLARE_AI_VISION_MODELS = [
  CLOUDFLARE_AI_DEFAULT_MODEL,
  CLOUDFLARE_AI_FALLBACK_MODEL,
] as const;

export const GROQ_FREE_MODELS = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
] as const;
export const GROQ_FREE_VISION_MODELS = [
  'qwen/qwen3.8-27b',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
] as const;

export const CEREBRAS_FREE_MODELS = ['qwen-3.8-27b', 'gpt-oss-120b'] as const;

export const SAMBANOVA_FREE_MODELS = [
  'gemma-4-31B-it',
  'gpt-oss-120b',
  'GLM-5.3',
  'MiniMax-M3.1-Flash',
] as const;
export const SAMBANOVA_FREE_VISION_MODELS = ['gemma-4-31B-it'] as const;

export const MISTRAL_FREE_MODELS = [
  'mistral-small-latest',
  'pixtral-12b-2409',
] as const;
export const MISTRAL_FREE_VISION_MODELS = [
  'mistral-small-latest',
  'pixtral-12b-2409',
] as const;

export const ZAI_FREE_MODELS = ['GLM-4.6V-Flash', 'GLM-4.7-Flash'] as const;
export const ZAI_FREE_VISION_MODELS = ['GLM-4.6V-Flash'] as const;

export const OPENCODE_VISION_MODELS = ['nemotron-3.5-super-vl-free'] as const;

// Note: Intentionally excludes lower-tier gpt-oss 120B across OpenCode tiers.
export const OPENCODE_MODEL_MAP: Record<string, string[]> = {
  'gemini-4-kripton': ['deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free'],
  'gemini-4-ultra': ['deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free'],
  'gemini-4-carbon': ['deepseek-v4.1-flash-free', 'nemotron-3.5-super-vl-free'],
  'claude-opus-5-5': ['nemotron-3.5-super-vl-free', 'deepseek-v4.1-flash-free'],
  'gemini-4-apex': ['nemotron-3.5-super-vl-free', 'deepseek-v4.1-flash-free'],
  'gemini-4-neon': ['nemotron-3.5-lightning-free', 'flint-v1.1-free'],
  'gemini-4-argon': ['flint-v1.1-free', 'nemotron-3.5-lightning-free'],
  'skydive-auto': ['nemotron-3.5-lightning-free', 'flint-v1.1-free'],
  'gemini-4-hydrogen': ['nemotron-3.5-super-vl-free', 'mimo-v2.6-flash-free'],
  'claude-fable-5-2': ['nemotron-3.5-super-vl-free', 'nemotron-3.5-lightning-free'],
  'gemini-4-vision': ['nemotron-3.5-super-vl-free', 'nemotron-3.5-lightning-free'],
};

function stripBrandPrefix(model: string): string {
  const lower = model.trim().toLowerCase();
  if (lower.startsWith('google/')) return lower.slice('google/'.length);
  if (lower.startsWith('anthropic/')) return lower.slice('anthropic/'.length);
  return lower;
}

export function resolveGeminiFreeModels(_requestedModel: string, _hasImages = false): string[] {
  return [...GEMINI_FREE_MODELS];
}

export function resolveCloudflareAiModels(_requestedModel: string, _hasImages = false): string[] {
  return [...CLOUDFLARE_AI_MODELS];
}

export function resolveGroqFreeModels(requestedModel: string, hasImages = false): string[] {
  if (hasImages) {
    return [...GROQ_FREE_VISION_MODELS];
  }
  const key = stripBrandPrefix(requestedModel);
  if (
    key === 'gemini-4-kripton' ||
    key === 'gemini-4-ultra' ||
    key === 'gemini-4-carbon' ||
    key === 'claude-opus-5-5' ||
    key === 'gemini-4-apex'
  ) {
    return ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
  }
  return ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
}

export function resolveCerebrasFreeModels(_requestedModel: string, hasImages = false): string[] {
  if (hasImages) return [];
  return [...CEREBRAS_FREE_MODELS];
}

export function resolveSambaNovaFreeModels(_requestedModel: string, hasImages = false): string[] {
  if (hasImages) return [...SAMBANOVA_FREE_VISION_MODELS];
  return [...SAMBANOVA_FREE_MODELS];
}

export function resolveMistralFreeModels(_requestedModel: string, hasImages = false): string[] {
  if (hasImages) return [...MISTRAL_FREE_VISION_MODELS];
  return [...MISTRAL_FREE_MODELS];
}

export function resolveZaiFreeModels(_requestedModel: string, hasImages = false): string[] {
  if (hasImages) {
    return [...ZAI_FREE_VISION_MODELS];
  }
  return ['GLM-4.7-Flash', 'GLM-4.6V-Flash'];
}

export function resolveOpenCodeModels(requestedModel: string, hasImages = false): string[] {
  if (hasImages) {
    return [...OPENCODE_VISION_MODELS];
  }
  const key = stripBrandPrefix(requestedModel);
  return OPENCODE_MODEL_MAP[key] || ['deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free'];
}

export function getProviderModelCatalog(): Record<UpstreamProviderId, string[]> {
  const unique = (items: string[]) => Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));
  return {
    nvidia_nim: unique([
      ...Object.values(GEMINI_4_NIM_MODEL_MAP),
      ...NIM_FAILOVER_CHAIN,
      NIM_VISION_FALLBACK_MODEL,
    ]),
    gemini_free: [...GEMINI_FREE_MODELS],
    cloudflare_ai: [...CLOUDFLARE_AI_MODELS],
    zai_free: [...ZAI_FREE_MODELS],
    groq_free: [...GROQ_FREE_MODELS],
    cerebras_free: [...CEREBRAS_FREE_MODELS],
    sambanova_free: [...SAMBANOVA_FREE_MODELS],
    mistral_free: [...MISTRAL_FREE_MODELS],
    opencode: unique(Object.values(OPENCODE_MODEL_MAP).flat()),
  };
}

function isUpstreamProviderId(val: unknown): val is UpstreamProviderId {
  return typeof val === 'string' && ALL_UPSTREAM_PROVIDERS.includes(val as UpstreamProviderId);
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

interface TokenBucketState {
  tokens: number;
  lastRefillMs: number;
}

export class ProviderRateLimiter {
  private readonly limits: Record<UpstreamProviderId, number>;
  private readonly buckets = new Map<UpstreamProviderId, TokenBucketState>();

  constructor(limits: Partial<Record<UpstreamProviderId, number>> = {}) {
    this.limits = { ...DEFAULT_PROVIDER_RPM_LIMITS, ...limits };
  }

  private refill(provider: UpstreamProviderId, nowMs: number, multiplier = 1): TokenBucketState {
    const scale = Math.max(1, Math.floor(multiplier));
    const rpm = Math.max(1, (this.limits[provider] ?? DEFAULT_PROVIDER_RPM_LIMITS[provider]) * scale);
    let state = this.buckets.get(provider);
    if (!state) {
      state = { tokens: rpm, lastRefillMs: nowMs };
      this.buckets.set(provider, state);
      return state;
    }
    const elapsedMs = Math.max(0, nowMs - state.lastRefillMs);
    if (elapsedMs > 0) {
      state.tokens = Math.min(rpm, state.tokens + elapsedMs * (rpm / 60_000));
      state.lastRefillMs = nowMs;
    }
    return state;
  }

  tryConsume(provider: UpstreamProviderId, nowMs = Date.now(), cost = 1, multiplier = 1): boolean {
    const state = this.refill(provider, nowMs, multiplier);
    if (state.tokens >= cost) {
      state.tokens -= cost;
      return true;
    }
    return false;
  }

  getAvailableTokens(provider: UpstreamProviderId, nowMs = Date.now(), multiplier = 1): number {
    return this.refill(provider, nowMs, multiplier).tokens;
  }

  reset(provider?: UpstreamProviderId): void {
    if (provider) {
      this.buckets.delete(provider);
      return;
    }
    this.buckets.clear();
  }
}

interface BreakerRecord {
  openedUntilMs: number;
  lastStatus: number | null;
  lastError: string | null;
  failCount: number;
  consecutiveFailures: number;
  successCount: number;
  lastLatencyMs: number | null;
}

export const DEFAULT_PROVIDER_429_COOLDOWN_MS = 12_000;
export const MIN_PROVIDER_429_COOLDOWN_MS = 1_000;
export const MAX_PROVIDER_429_COOLDOWN_MS = 120_000;
export const DAILY_EXHAUSTION_COOLDOWN_MS = 600_000;
export const SERVER_5XX_COOLDOWN_MS = 20_000;
export const NOT_FOUND_COOLDOWN_MS = 90_000;

export const DAILY_QUOTA_EXHAUSTION_RE =
  /\b(?:daily limit|daily quota|neurons?|quota exceeded for the day|per day|requests per day|tokens per day|requests_per_day|tokens_per_day|free allocation|day limit|insufficient credits?|out of credits?|billing hard limit|billing disabled|billing not active|payment required)\b|PerDay/i;

const PER_MINUTE_QUOTA_RE =
  /\b(?:per minute|requests per minute|tokens per minute|rpm|tpm|per second)\b|PerMinute/i;
const STRICT_DAILY_QUOTA_RE =
  /\b(?:daily limit|daily quota|neurons?|quota exceeded for the day|per day|requests per day|tokens per day|requests_per_day|tokens_per_day|day limit)\b|PerDay/i;

export function isDailyQuotaExhausted(errorText: string): boolean {
  if (PER_MINUTE_QUOTA_RE.test(errorText) && !STRICT_DAILY_QUOTA_RE.test(errorText)) {
    return false;
  }
  return DAILY_QUOTA_EXHAUSTION_RE.test(errorText);
}

export type CloudChatErrorCode =
  | 'request_too_large'
  | 'quota_exceeded'
  | 'deepdive_quota_exceeded'
  | 'provider_rate_limited'
  | 'all_providers_cooldown'
  | 'provider_circuit_open'
  | 'local_rate_limited'
  | 'no_providers_configured'
  | 'provider_auth_failed'
  | 'unsupported_capability'
  | 'upstream_waf_blocked'
  | 'upstream_timeout'
  | 'upstream_network_error'
  | 'upstream_5xx'
  | 'provider_unavailable'
  | 'client_canceled';

export class ProviderCircuitBreaker {
  private readonly records = new Map<UpstreamProviderId, BreakerRecord>();
  private readonly rapidSamples = new Map<string,{ ms:number; at:number }>();
  private readonly generalSamples = new Map<string, { ms: number; at: number }>();
  private readonly limitedUntil = new Map<UpstreamProviderId,number>();
  private readonly inFlight = new Map<UpstreamProviderId, number>();

  acquireInFlight(provider: UpstreamProviderId): void {
    this.inFlight.set(provider, (this.inFlight.get(provider) ?? 0) + 1);
  }

  releaseInFlight(provider: UpstreamProviderId): void {
    const next = (this.inFlight.get(provider) ?? 0) - 1;
    if (next <= 0) {
      this.inFlight.delete(provider);
    } else {
      this.inFlight.set(provider, next);
    }
  }

  getInFlight(provider: UpstreamProviderId): number {
    return this.inFlight.get(provider) ?? 0;
  }

  observeRapid(
    provider: UpstreamProviderId,
    vision: boolean,
    headers: Headers,
    now: number,
    ms?: number,
    allowLimitUpdate = true,
  ) {
    if (ms !== undefined) {
      const key = provider + (vision ? '/vision' : '/text');
      const prior = this.rapidLatency(provider,vision,now);
      this.rapidSamples.set(key,{ms: prior === undefined ? ms : prior*.7 + ms*.3,at:now});
    }
    if (!allowLimitUpdate) return;
    const remReq = headers.get('x-ratelimit-remaining-requests') ?? headers.get('ratelimit-remaining');
    const remTok = headers.get('x-ratelimit-remaining-tokens');
    const retry = parseRetryAfterHeaderMs(headers.get('retry-after'), MAX_PROVIDER_429_COOLDOWN_MS, now);
    let delay = retry ?? 0;
    if (remReq?.trim() === '0') {
      const resetReq = parseResetDurationMs(
        headers.get('x-ratelimit-reset-requests') ?? headers.get('ratelimit-reset'),
        now,
        MAX_PROVIDER_429_COOLDOWN_MS,
      );
      if (resetReq !== null) delay = Math.max(delay, resetReq);
    }
    if (remTok?.trim() === '0') {
      const resetTok = parseResetDurationMs(
        headers.get('x-ratelimit-reset-tokens'),
        now,
        MAX_PROVIDER_429_COOLDOWN_MS,
      );
      if (resetTok !== null) delay = Math.max(delay, resetTok);
    }
    if (Number.isFinite(delay) && delay > 0) {
      this.limitedUntil.set(
        provider,
        Math.max(this.limitedUntil.get(provider) ?? 0, now + delay),
      );
    }
  }
  blockedStatus(provider: UpstreamProviderId, now:number) {
    if (this.rapidLimited(provider,now)) return 429;
    const code = this.records.get(provider)?.lastStatus;
    return code && [401,402,403,429].includes(code) ? code : 503;
  }
  rapidLimited(provider: UpstreamProviderId, now: number) {
    return (this.limitedUntil.get(provider) ?? 0) > now;
  }
  getCooldownUntilMs(provider: UpstreamProviderId, nowMs = Date.now()): number {
    const opened = this.records.get(provider)?.openedUntilMs ?? 0;
    const limited = this.limitedUntil.get(provider) ?? 0;
    const until = Math.max(opened, limited);
    return until > nowMs ? until : 0;
  }
  getProviderCooldowns(providers: UpstreamProviderId[], nowMs = Date.now()): Record<string, number> {
    const out: Record<string, number> = {};
    for (const p of providers) {
      const until = this.getCooldownUntilMs(p, nowMs);
      if (until > nowMs) {
        out[p] = until - nowMs;
      }
    }
    return out;
  }
  rapidLatency(provider: UpstreamProviderId, vision: boolean, now:number) {
    const rec = this.rapidSamples.get(provider + (vision ? '/vision' : '/text'));
    return rec && now >= rec.at && now-rec.at < 300000 ? rec.ms : undefined;
  }
  generalLatency(provider: UpstreamProviderId, vision: boolean, now: number): number | undefined {
    const rec = this.generalSamples.get(provider + (vision ? '/vision' : '/text'));
    return rec && now >= rec.at && now - rec.at < 300_000 ? rec.ms : undefined;
  }
  recordGeneralLatency(
    provider: UpstreamProviderId,
    vision: boolean,
    ms: number,
    now: number,
    penalize = false,
  ): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const key = provider + (vision ? '/vision' : '/text');
    const prior = this.generalLatency(provider, vision, now);
    const effectiveMs = penalize ? Math.max(ms, 12_000) : ms;
    const next = prior === undefined ? effectiveMs : prior * 0.65 + effectiveMs * 0.35;
    this.generalSamples.set(key, { ms: next, at: now });
  }
  readonly rateLimiter: ProviderRateLimiter;

  constructor(rateLimiter?: ProviderRateLimiter) {
    this.rateLimiter = rateLimiter ?? new ProviderRateLimiter();
  }

  private getOrCreate(provider: UpstreamProviderId): BreakerRecord {
    let rec = this.records.get(provider);
    if (!rec) {
      rec = {
        openedUntilMs: 0,
        lastStatus: null,
        lastError: null,
        failCount: 0,
        consecutiveFailures: 0,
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
    rec.consecutiveFailures = 0;
    rec.successCount += 1;
    rec.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    this.limitedUntil.delete(provider);
  }

  recordFailure(
    provider: UpstreamProviderId,
    status: number,
    errorText: string,
    nowMs = Date.now(),
    retryAfterMs?: number | null,
  ): void {
    const rec = this.getOrCreate(provider);
    const consecutive = rec.lastStatus === 200 ? 1 : rec.consecutiveFailures + 1;
    rec.consecutiveFailures = consecutive;
    rec.lastStatus = status;
    rec.lastError = providerFailureMessage(status, errorText);
    rec.failCount += 1;

    if (status === 401 || status === 402 || status === 403) {
      rec.openedUntilMs = nowMs + 15 * 60 * 1000;
    } else if (status === 429) {
      let cooldownMs: number;
      if (isDailyQuotaExhausted(errorText)) {
        cooldownMs = DAILY_EXHAUSTION_COOLDOWN_MS;
      } else if (
        typeof retryAfterMs === 'number' &&
        Number.isFinite(retryAfterMs) &&
        retryAfterMs >= 0
      ) {
        cooldownMs = Math.min(
          MAX_PROVIDER_429_COOLDOWN_MS,
          Math.max(MIN_PROVIDER_429_COOLDOWN_MS, Math.round(retryAfterMs)),
        );
      } else {
        cooldownMs = DEFAULT_PROVIDER_429_COOLDOWN_MS;
      }
      const until = nowMs + cooldownMs;
      rec.openedUntilMs = until;
      this.limitedUntil.set(provider, Math.max(this.limitedUntil.get(provider) ?? 0, until));
    } else if ((status >= 500 || status === 0) && consecutive >= 2) {
      rec.openedUntilMs = nowMs + SERVER_5XX_COOLDOWN_MS;
    } else if (status === 404 && consecutive >= 2) {
      rec.openedUntilMs = nowMs + NOT_FOUND_COOLDOWN_MS;
    } else if (status >= 400 && status < 500 && consecutive >= 4) {
      rec.openedUntilMs = nowMs + 60_000;
    }
  }

  recordPoolCooldown(
    provider: UpstreamProviderId,
    status: number,
    errorText: string,
    cooldownUntilMs: number,
    nowMs = Date.now(),
  ): void {
    const rec = this.getOrCreate(provider);
    const consecutive = rec.lastStatus === 200 ? 1 : rec.consecutiveFailures + 1;
    rec.consecutiveFailures = consecutive;
    rec.lastStatus = status;
    rec.lastError = providerFailureMessage(status, errorText);
    rec.failCount += 1;
    const until = Math.max(nowMs + MIN_PROVIDER_429_COOLDOWN_MS, Math.round(cooldownUntilMs));
    rec.openedUntilMs = until;
    this.limitedUntil.set(provider, Math.max(this.limitedUntil.get(provider) ?? 0, until));
  }

  recordWafBlock(
    provider: UpstreamProviderId,
    _errorText = 'Upstream WAF/HTML block',
    nowMs = Date.now(),
  ): void {
    const rec = this.getOrCreate(provider);
    const consecutive = rec.lastStatus === 200 ? 1 : rec.consecutiveFailures + 1;
    rec.consecutiveFailures = consecutive;
    rec.lastStatus = 503;
    rec.lastError =
      'Upstream AI provider blocked the request (WAF/HTML response). Retry shortly or try another model.';
    rec.failCount += 1;
    if (consecutive >= 2) {
      rec.openedUntilMs = Math.max(rec.openedUntilMs, nowMs + 60_000);
    }
  }

  reset(provider?: UpstreamProviderId): void {
    if (provider) {
      const rec = this.records.get(provider);
      if (rec) {
        rec.openedUntilMs = 0;
        rec.lastError = null;
        rec.lastStatus = null;
        rec.consecutiveFailures = 0;
      }
      this.limitedUntil.delete(provider);
      this.inFlight.delete(provider);
      this.rapidSamples.delete(`${provider}/vision`);
      this.rapidSamples.delete(`${provider}/text`);
      if (provider === 'nvidia_nim') nimKeyPool.reset();
      if (provider === 'gemini_free') geminiKeyPool.reset();
      if (provider === 'groq_free') groqKeyPool.reset();
      if (provider === 'cerebras_free') cerebrasKeyPool.reset();
      if (provider === 'sambanova_free') sambanovaKeyPool.reset();
      if (provider === 'mistral_free') mistralKeyPool.reset();
      this.rateLimiter.reset(provider);
      return;
    }
    for (const rec of this.records.values()) {
      rec.openedUntilMs = 0;
      rec.lastError = null;
      rec.lastStatus = null;
      rec.consecutiveFailures = 0;
    }
    this.limitedUntil.clear();
    this.inFlight.clear();
    this.rapidSamples.clear();
    nimKeyPool.reset();
    geminiKeyPool.reset();
    groqKeyPool.reset();
    cerebrasKeyPool.reset();
    sambanovaKeyPool.reset();
    mistralKeyPool.reset();
    this.rateLimiter.reset();
  }

  getHealthReport(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): ProviderHealthEntry[] {
    const providers: UpstreamProviderId[] = [...ALL_UPSTREAM_PROVIDERS];
    return providers.map((provider) => {
      const rec = this.getOrCreate(provider);
      const { keys, pool } = getProviderApiKeysAndPool(provider, env);
      const keyStats = pool
        ? pool.getStats(keys, nowMs)
        : { total_keys: keys.length, healthy_keys: keys.length, cooling_keys: 0 };
      const configured = keyStats.total_keys > 0;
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
        key_count: keyStats.total_keys,
        healthy_key_count: keyStats.healthy_keys,
      };
    });
  }
}

function getProviderApiKeysAndPool(
  provider: UpstreamProviderId,
  env: NodeJS.ProcessEnv = process.env,
): { keys: string[]; pool: ApiKeyPool | null } {
  if (provider === 'gemini_free') {
    return { keys: getGeminiApiKeys(env), pool: geminiKeyPool };
  }
  if (provider === 'groq_free') {
    return { keys: getGroqApiKeys(env), pool: groqKeyPool };
  }
  if (provider === 'cerebras_free') {
    return { keys: getCerebrasApiKeys(env), pool: cerebrasKeyPool };
  }
  if (provider === 'sambanova_free') {
    return { keys: getSambaNovaApiKeys(env), pool: sambanovaKeyPool };
  }
  if (provider === 'mistral_free') {
    return { keys: getMistralApiKeys(env), pool: mistralKeyPool };
  }
  if (provider === 'nvidia_nim') {
    return { keys: getNimApiKeys(env), pool: nimKeyPool };
  }
  if (provider === 'cloudflare_ai') {
    const cfCfg = resolveCloudflareImageConfig(env);
    return { keys: cfCfg.accountId && cfCfg.apiToken ? [cfCfg.apiToken] : [], pool: null };
  }
  const val = provider === 'opencode' ? env.OPENCODE_API_KEY : env.ZAI_API_KEY;
  const trimmed = val?.trim();
  return { keys: trimmed && trimmed.length > 0 ? [trimmed] : [], pool: null };
}

export function getProviderApiKey(
  provider: UpstreamProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const { keys, pool } = getProviderApiKeysAndPool(provider, env);
  if (keys.length === 0) return null;
  if (pool) {
    return pool.getCandidateKeys(keys)[0] ?? null;
  }
  return keys[0] ?? null;
}

export function getProviderBaseUrl(
  provider: UpstreamProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let raw: string;
  if (provider === 'cloudflare_ai') {
    const cfCfg = resolveCloudflareImageConfig(env);
    raw =
      env.CLOUDFLARE_AI_BASE_URL ||
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfCfg.accountId)}/ai/v1`;
  } else if (provider === 'gemini_free') {
    raw = env.GEMINI_OPENAI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai';
  } else if (provider === 'groq_free') {
    raw = env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
  } else if (provider === 'cerebras_free') {
    raw = env.CEREBRAS_BASE_URL || 'https://api.cerebras.ai/v1';
  } else if (provider === 'sambanova_free') {
    raw = env.SAMBANOVA_BASE_URL || 'https://api.sambanova.ai/v1';
  } else if (provider === 'mistral_free') {
    raw = env.MISTRAL_BASE_URL || 'https://api.mistral.ai/v1';
  } else if (provider === 'zai_free') {
    raw = env.ZAI_BASE_URL || 'https://api.z.ai/api/paas/v4';
  } else if (provider === 'opencode') {
    raw = env.OPENCODE_BASE_URL || 'https://opencode.ai/zen/v1';
  } else {
    raw = env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1';
  }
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

export function sanitizeProviderErrorText(raw: string, extraKeys: string[] = []): string {
  const input = String(raw || '');
  const condensed = looksLikeHtmlErrorPayload(input) ? summarizeHtmlErrorText(input) : input;
  const activeSecrets = [
    ...getGroqApiKeys(process.env),
    ...getGeminiApiKeys(process.env),
    ...getNimApiKeys(process.env),
    ...getCerebrasApiKeys(process.env),
    ...getSambaNovaApiKeys(process.env),
    ...getMistralApiKeys(process.env),
    ...extraKeys,
  ];
  return redactSecretValues(condensed, activeSecrets)
    .replace(/https?:\/\/api\.runcrate\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/opencode\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/integrate\.api\.nvidia\.com[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/generativelanguage\.googleapis\.com[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/aiplatform\.googleapis\.com[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/api\.cloudflare\.com[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/api\.groq\.com[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/api\.cerebras\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/api\.sambanova\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/api\.mistral\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/api\.z\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\.[0-9A-Za-z._-]{16,}|gsk_[0-9A-Za-z_-]{12,}|nvapi-[0-9A-Za-z_-]{12,}|csk-[0-9A-Za-z_-]{12,})\b/g, '[redacted]')
    .replace(
      /RUNCRATE_API_KEY|OPENCODE_API_KEY|NVIDIA_NIM_API_KEYS|NVIDIA_NIM_API_KEY|GEMINI_API_KEYS|GEMINI_API_KEY|GOOGLE_API_KEYS|GOOGLE_API_KEY|CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|GROQ_API_KEYS|GROQ_API_KEY|CEREBRAS_API_KEYS|CEREBRAS_API_KEY|SAMBANOVA_API_KEYS|SAMBANOVA_API_KEY|MISTRAL_API_KEYS|MISTRAL_API_KEY|ZAI_API_KEY/g,
      'Cloud AI service key',
    )
    .replace(/\b(?:runcrate|opencode|nvidia[_ -]?nim|gemini_free|cloudflare_ai|groq_free|cerebras_free|sambanova_free|mistral_free|zai_free)\b/gi, 'Gemini 4 Studio');
}

function buildOpenAiCompatiblePayload(
  body: Record<string, unknown>,
  upstreamModel: string,
  effectiveEffort: StudioReasoningEffort,
  provider?: UpstreamProviderId,
  opts?: { rapid?: boolean },
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...body };
  delete payload.chat_template_kwargs;
  delete payload.enable_thinking;
  payload.model = upstreamModel;
  applySafeSamplingDefaults(payload);
  // Cloudflare Workers AI Gemma 4 enables hidden thinking by default; disable it for rapid/off calls.
  if (
    provider === 'cloudflare_ai' &&
    upstreamModel.toLowerCase().includes('gemma-4') &&
    (effectiveEffort === 'off' || opts?.rapid === true)
  ) {
    payload.chat_template_kwargs = { enable_thinking: false };
  }
  const minOutputFloor =
    upstreamModel === 'glm-5.3-flash' || upstreamModel === 'z-ai/glm-5.3-flash'
      ? GLM_FLASH_MIN_OUTPUT_TOKENS
      : 1;
  if (typeof payload.max_tokens === 'number' && Number.isFinite(payload.max_tokens) && payload.max_tokens > 0) {
    payload.max_tokens = Math.max(minOutputFloor, Math.floor(payload.max_tokens));
  } else if (minOutputFloor > 1) {
    payload.max_tokens = minOutputFloor;
  } else {
    delete payload.max_tokens;
  }
  // Groq qwen3 models accept reasoning_effort: 'none' | 'default'
  const isGroqQwen3 = provider === 'groq_free' && upstreamModel.toLowerCase().includes('qwen3');
  const isGeminiFreeCompat = provider === 'gemini_free';
  const allowReasoningEffort =
    provider === 'opencode' ||
    (provider === 'groq_free' && upstreamModel.startsWith('openai/gpt-oss-')) ||
    !provider;
  if (isGeminiFreeCompat) {
    if (effectiveEffort === 'off') {
      payload.reasoning_effort = 'none';
    } else {
      payload.reasoning_effort =
        effectiveEffort === 'xhigh' || effectiveEffort === 'max' || effectiveEffort === 'adaptive'
          ? 'high'
          : effectiveEffort;
    }
  } else if (isGroqQwen3) {
    payload.reasoning_effort = effectiveEffort === 'off' ? 'none' : 'default';
  } else if (allowReasoningEffort && effectiveEffort !== 'off') {
    payload.reasoning_effort =
      effectiveEffort === 'xhigh' || effectiveEffort === 'max' || effectiveEffort === 'adaptive'
        ? 'high'
        : effectiveEffort;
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

export interface EffortApplicationResult {
  requested: StudioReasoningEffort;
  applied: string | null;
  status: 'applied' | 'mapped' | 'unsupported';
  reason?: string;
}

export function resolveProviderEffortPlan(
  provider: UpstreamProviderId,
  upstreamModel: string,
  requested: StudioReasoningEffort,
  opts?: { rapid?: boolean },
): EffortApplicationResult {
  const eff = opts?.rapid ? 'off' : requested;
  const lower = upstreamModel.toLowerCase();
  if (provider === 'gemini_free') {
    const mapped = resolveGeminiThinkingConfig(upstreamModel, eff, Boolean(opts?.rapid));
    return {
      requested,
      applied: mapped.applied,
      status: mapped.status,
      ...(mapped.status === 'unsupported' ? { reason: 'model_no_thinking_config' } : {}),
    };
  }
  if (provider === 'nvidia_nim') {
    if (eff === 'off') {
      return { requested, applied: 'off', status: 'applied' };
    }
    if (lower.includes('glm-5.3') || lower.includes('nemotron-3.5') || lower.includes('nemotron-3-nano-omni') || lower.includes('qwen4')) {
      const clamped = eff === 'xhigh' || eff === 'max' || eff === 'adaptive' ? 'high' : eff;
      return {
        requested,
        applied: clamped,
        status: clamped === requested ? 'applied' : 'mapped',
      };
    }
    return { requested, applied: null, status: 'unsupported', reason: 'model_effort_unsupported' };
  }
  if (provider === 'groq_free') {
    if (upstreamModel.startsWith('openai/gpt-oss-')) {
      if (eff === 'off') return { requested, applied: null, status: 'unsupported', reason: 'gpt_oss_no_off' };
      const clamped = eff === 'xhigh' || eff === 'max' || eff === 'adaptive' ? 'high' : eff;
      return { requested, applied: clamped, status: clamped === requested ? 'applied' : 'mapped' };
    }
    if (lower.includes('qwen3')) {
      return {
        requested,
        applied: eff === 'off' ? 'none' : 'default',
        status: eff === 'off' ? 'applied' : 'mapped',
        reason: 'groq_qwen3_binary_effort',
      };
    }
    return { requested, applied: null, status: 'unsupported', reason: 'groq_model_effort_unsupported' };
  }
  if (provider === 'cloudflare_ai') {
    if (eff === 'off' && lower.includes('gemma-4')) {
      return { requested, applied: 'off', status: 'applied' };
    }
    return { requested, applied: null, status: 'unsupported', reason: 'cloudflare_no_effort_levels' };
  }
  if (provider === 'zai_free') {
    return { requested, applied: null, status: 'unsupported', reason: 'zai_no_effort_param' };
  }
  if (provider === 'opencode') {
    const supportsEffort = lower.includes('deepseek-v4') || lower.includes('nemotron-3.5');
    if (!supportsEffort || eff === 'off') {
      return { requested, applied: null, status: 'unsupported', reason: 'opencode_model_effort_unsupported' };
    }
    const clamped = eff === 'xhigh' || eff === 'max' || eff === 'adaptive' ? 'high' : eff;
    return { requested, applied: clamped, status: clamped === requested ? 'applied' : 'mapped' };
  }
  return { requested, applied: null, status: 'unsupported' };
}

export function isUpstreamWafOrHtmlBlock(
  status: number,
  contentType: string,
  bodyText: string,
): boolean {
  if (![400, 403, 406, 429, 503].includes(status)) return false;
  const ct = contentType.toLowerCase();
  const sample = bodyText.slice(0, 2048).toLowerCase();
  const looksHtml =
    ct.includes('text/html') ||
    sample.includes('<!doctype html') ||
    sample.includes('<html');
  const looksJson = ct.includes('application/json') || ct.includes('+json');
  const hasCloudflareSig =
    sample.includes('attention required') ||
    sample.includes('cloudflare') ||
    sample.includes('cf-ray') ||
    sample.includes('ray id');
  const hasWafCue =
    hasCloudflareSig ||
    sample.includes('access denied') ||
    sample.includes('request blocked') ||
    sample.includes('blocked by') ||
    sample.includes('waf') ||
    sample.includes('forbidden');
  return (
    looksHtml ||
    (!looksJson && hasCloudflareSig) ||
    (status === 403 && !looksJson && hasWafCue) ||
    (status === 400 && !looksJson && hasWafCue && sample.includes('<'))
  );
}

const UNSUPPORTED_PARAM_RE =
  /reasoning_effort|chat_template_kwargs|enable_thinking|clear_thinking|stream_options|extra_body|unrecognized request argument|extra inputs are not permitted|unsupported parameter|unknown field|additional properties|thinking_?config|thinking_?level|thinking_?budget/i;

export interface MultiProviderDispatchResult {
  upstreamResp: Response | null;
  lastNetworkErr: any;
  provider: UpstreamProviderId | null;
  providerTier: PublicProviderTier | 'none';
  upstreamModel: string | null;
  failoverCount: number;
  attempts?: number;
  latencyMs: number;
  routeMs?: number;
  effortRequested?: StudioReasoningEffort;
  effortApplied?: string | null;
  effortStatus?: 'applied' | 'mapped' | 'unsupported';
  wafBlocked?: boolean;
  timedOut?: boolean;
  canceled?: boolean;
  errorCode?: CloudChatErrorCode;
  providerStatus?: number | null;
  retryable?: boolean;
  retryAfterMs?: number | null;
  cooldownUntilMs?: number | null;
  providerCooldowns?: Record<string, number>;
  attemptTrace?: string[];
  noProvidersConfigured: boolean;
}

function isModelCapable(
  provider: UpstreamProviderId,
  modelId: string,
  hasImages: boolean,
  hasTools: boolean,
): boolean {
  if (hasTools && provider === 'zai_free') {
    return false;
  }
  if (!hasImages) {
    return true;
  }
  if (provider === 'nvidia_nim') return NIM_VISION_CAPABLE_MODELS.has(modelId);
  if (provider === 'gemini_free') {
    return (
      (GEMINI_FREE_VISION_MODELS as readonly string[]).includes(modelId) ||
      (VERTEX_EXPRESS_FALLBACK_MODELS as readonly string[]).includes(modelId)
    );
  }
  if (provider === 'cloudflare_ai') {
    return (CLOUDFLARE_AI_VISION_MODELS as readonly string[]).includes(modelId);
  }
  if (provider === 'groq_free') {
    return (GROQ_FREE_VISION_MODELS as readonly string[]).includes(modelId);
  }
  if (provider === 'cerebras_free') {
    return false;
  }
  if (provider === 'sambanova_free') {
    return (SAMBANOVA_FREE_VISION_MODELS as readonly string[]).includes(modelId);
  }
  if (provider === 'mistral_free') {
    return (MISTRAL_FREE_VISION_MODELS as readonly string[]).includes(modelId);
  }
  if (provider === 'zai_free') {
    return (ZAI_FREE_VISION_MODELS as readonly string[]).includes(modelId);
  }
  if (provider === 'opencode') {
    return (OPENCODE_VISION_MODELS as readonly string[]).includes(modelId);
  }
  return false;
}

const RETRIABLE_ERROR_BODY_RE =
  /degraded|cannot be invoked|temporarily unavailable|content safety screening|multimodal|model|not found|unsupported|unknown|unrecognized request argument|extra inputs are not permitted|invalid_request_error|additional properties|reasoning_effort|chat_template_kwargs|enable_thinking|clear_thinking|stream_options/i;

export function parseRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  maxCapMs = 1_500,
): number | null {
  return parseRetryAfterHeaderMs(retryAfterHeader, maxCapMs);
}

export function computeBackoffDelayMs(
  attemptIndex: number,
  retryAfterHeader?: string | null,
  opts?: { baseMs?: number; maxMs?: number },
): number {
  const baseMs = Math.max(0, opts?.baseMs ?? 120);
  const maxMs = Math.max(baseMs, opts?.maxMs ?? 1_500);
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, maxMs);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  return Math.min(maxMs, Math.round(baseMs * Math.pow(2, Math.max(0, attemptIndex))));
}

async function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  if ((status === 400 || status === 503) && RETRIABLE_ERROR_BODY_RE.test(bodyText)) {
    return true;
  }
  return false;
}

export function providerFailureMessage(status: number, detail = ''): string {
  if (status === 413) return 'Request too large (HTTP 413). Shorten the conversation or reduce attachments.';
  if (status === 429) return 'AI providers are rate limited (429). Retry in a minute.';
  if ([401, 402, 403].includes(status)) return 'Cloud AI provider access denied (' + status + '). Check provider access in Admin.';
  if (status === 404) return 'No available AI model route (404). Check model routing in Admin.';
  if (/multimodal|image_url|unsupported image/i.test(detail)) return 'No available vision model accepted the image. Retry with a smaller PNG or JPEG.';
  if (/tool.call|tool_choice|function.call/i.test(detail)) return 'No available model accepted the tool request. Check tool compatibility.';
  if (/timeout|timed out|stalled/i.test(detail)) return 'Cloud AI timed out before responding. Retry shortly.';
  return 'Cloud AI could not complete the request (HTTP ' + status + '). Retry or check provider health.';
}

type CheckedResponse = { ok: true; response: Response } | { ok: false; errorText: string; status: number };

function responseError(value: any): CheckedResponse | null {
  const error = value?.error || value?.errors?.[0] || value?.choices?.[0]?.error;
  if (!error && value?.success !== false && value?.choices?.[0]?.finish_reason !== 'error') return null;
  const errorText = String(error?.message || error || 'AI generation failed');
  const code = Number(error?.code ?? error?.status ?? value?.status);
  const status = Number.isInteger(code) && code >= 400 && code < 600 ? code :
    /rate.limit|too many requests/i.test(errorText) ? 429 : 502;
  return { ok: false, errorText, status };
}

// Keep headers private until there is usable output. Network chunks may split UTF-8,
// JSON or CRLF anywhere, and keepalives and role-only deltas are not success.
export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 45_000;
export const RAPID_SSE_IDLE_TIMEOUT_MS = 12_000;

async function readWithIdleTimeout<T>(
  promise: Promise<T>,
  idleTimeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`AI stream idle timed out after ${idleTimeoutMs}ms`));
          queueMicrotask(onTimeout);
        }, idleTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function checkFirstOutput(
  resp: Response,
  streaming: boolean,
  signal: AbortSignal,
  ignoreReasoningOnly = false,
  idleTimeoutMs = DEFAULT_SSE_IDLE_TIMEOUT_MS,
  onStreamEnd?: () => void,
): Promise<CheckedResponse> {
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  const invalid = (errorText: string): CheckedResponse => ({ ok: false, errorText, status: 502 });
  if (!resp.body || ct.includes('text/html')) {
    void resp.body?.cancel().catch(() => {});
    return invalid('Missing AI response or unexpected HTML');
  }
  if (ct.includes('application/json') || (!streaming && !ct.includes('text/event-stream'))) {
    const reader = resp.body.getReader();
    const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    let text = '';
    try {
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        text += decoder.decode(value, { stream: !done });
        if (done) break;
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      return invalid('Invalid JSON response from AI provider');
    }
    const error = responseError(json);
    if (error) return error;
    const choice = json?.choices?.[0];
    const message = choice?.message;
    if (!message?.content?.length && !message?.tool_calls?.length && !message?.function_call?.name &&
        !message?.refusal && !choice?.text && choice?.finish_reason !== 'content_filter') {
      return invalid('Missing AI completion output');
    }
    return { ok: true, response: Response.json(json) };
  }
  const reader = resp.body.getReader();
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  const prefix: Uint8Array[] = [];
  let pending = '';
  let size = 0;
  let committed = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (value) {
        prefix.push(value);
        size += value.byteLength;
      }
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = done ? '' : lines.pop()!;
      for (const line of lines) {
        const raw = line.trim();
        if (/^event:\s*error$/.test(raw)) return invalid('AI stream error event');
        if (!raw.startsWith('data:') && !raw.startsWith('{')) continue;
        const data = raw.replace(/^data:\s*/, '');
        if (!data) continue;
        if (data === '[DONE]') return invalid('AI stream ended before generation');
        let obj: any;
        try {
          obj = JSON.parse(data);
        } catch {
          // Skip SSE keepalive/comment or non-JSON lines without triggering false failover.
          continue;
        }
        const error = responseError(obj);
        if (error) return error;
        const delta = obj?.choices?.[0]?.delta;
        const hasReasoning = Boolean(delta?.reasoning || delta?.reasoning_content);
        if (!delta?.content && !delta?.tool_calls?.length && (ignoreReasoningOnly || !hasReasoning)) continue;
        let streamClosed = false;
        const cleanupStream = () => {
          if (streamClosed) return;
          streamClosed = true;
          onStreamEnd?.();
        };
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of prefix) controller.enqueue(chunk);
            prefix.length = 0;
            if (done) {
              cleanupStream();
              controller.close();
            }
          },
          async pull(controller) {
            try {
              const next = await readWithIdleTimeout(
                reader.read(),
                idleTimeoutMs,
                () => {
                  cleanupStream();
                  void reader.cancel('idle timeout').catch(() => {});
                },
              );
              if (next.done) {
                cleanupStream();
                controller.close();
              } else {
                controller.enqueue(next.value);
              }
            } catch (err) {
              cleanupStream();
              controller.error(err);
            }
          },
          cancel: (reason) => {
            cleanupStream();
            return reader.cancel(reason);
          },
        });
        committed = true;
        return { ok: true, response: new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }) };
      }
      if (done || size > 262144) return invalid('Empty or invalid AI stream');
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!committed) void reader.cancel().catch(() => {});
  }
}

export function selectDeepDiveKeys(
  provider: UpstreamProviderId,
  allowedKeys: string[],
): string[] {
  if (
    provider === 'groq_free' ||
    provider === 'cerebras_free' ||
    provider === 'sambanova_free' ||
    provider === 'mistral_free'
  ) {
    return allowedKeys.slice(0, 3);
  }
  if (provider === 'gemini_free') {
    if (allowedKeys.length <= 2) {
      return allowedKeys;
    }
    const firstAiza = allowedKeys.find((k) => !isVertexExpressKey(k));
    const firstVertex = allowedKeys.find((k) => isVertexExpressKey(k));
    if (firstAiza !== undefined && firstVertex !== undefined) {
      return [firstAiza, firstVertex];
    }
    return allowedKeys.slice(0, 2);
  }
  return allowedKeys.slice(0, 2);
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
  backoffOpts?: { baseMs?: number; maxMs?: number };
  rateLimiter?: ProviderRateLimiter;
  nowMs?: number;
  firstOutputTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
}): Promise<MultiProviderDispatchResult> {
  const dispatchStartMs = performance.now();
  const routeDurationMs = (attemptMs = 0) => Math.max(0, Math.round(performance.now() - dispatchStartMs - attemptMs));
  const env = params.env ?? process.env;
  const nowMs = params.nowMs ?? Date.now();
  const rateLimiter = params.rateLimiter ?? params.breaker.rateLimiter;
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

  const { deepdive, ...providerBody } = params.body;
  const hasTools = Array.isArray(providerBody.tools) && providerBody.tools.length > 0;
  const hasZaiRestrictedFeature =
    hasTools || Boolean(providerBody.tool_choice) || Boolean(providerBody.response_format);
  const configured = [...new Set(order)].filter(
    (p) =>
      (!deepdive ||
        p === 'nvidia_nim' ||
        p === 'gemini_free' ||
        p === 'cloudflare_ai' ||
        p === 'groq_free' ||
        p === 'sambanova_free' ||
        p === 'mistral_free' ||
        (p === 'cerebras_free' && !params.hasImages) ||
        (p === 'zai_free' && env.DEEPDIVE_ZAI_VERIFIED === '1')) &&
      Boolean(getProviderApiKey(p, env)),
  );

  if (configured.length === 0) {
    return {
      upstreamResp: null,
      lastNetworkErr: new Error('No Cloud AI upstream providers are configured'),
      provider: null,
      providerTier: 'none',
      upstreamModel: null,
      failoverCount: 0,
      attempts: 0,
      latencyMs: 0,
      errorCode: 'no_providers_configured',
      providerStatus: null,
      retryable: false,
      retryAfterMs: null,
      cooldownUntilMs: null,
      providerCooldowns: {},
      attemptTrace: [],
      noProvidersConfigured: true,
    };
  }

  let candidateProviders = isPinned
    ? configured
    : configured.filter((p) => !params.breaker.isOpen(p, nowMs));
  let effectiveNowMs = nowMs;
  if (deepdive) {
    candidateProviders = candidateProviders.filter(
      (p) => !params.breaker.rapidLimited(p, effectiveNowMs) && !params.breaker.isOpen(p, effectiveNowMs),
    );
    if (!candidateProviders.length) {
      let providerCooldowns = params.breaker.getProviderCooldowns(configured, effectiveNowMs);
      let cooldownValues = Object.values(providerCooldowns).filter((v) => v > 0);
      let soonestReadyMs =
        cooldownValues.length > 0
          ? Math.min(...cooldownValues)
          : DEFAULT_PROVIDER_429_COOLDOWN_MS;
      if (
        params.nowMs === undefined &&
        !params.signal?.aborted &&
        soonestReadyMs > 0 &&
        soonestReadyMs <= 3_500
      ) {
        await sleepWithAbort(soonestReadyMs + 50, params.signal);
        effectiveNowMs = Date.now();
        if (!params.signal?.aborted) {
          candidateProviders = configured.filter(
            (p) => !params.breaker.rapidLimited(p, effectiveNowMs) && !params.breaker.isOpen(p, effectiveNowMs),
          );
          if (!candidateProviders.length) {
            providerCooldowns = params.breaker.getProviderCooldowns(configured, effectiveNowMs);
            cooldownValues = Object.values(providerCooldowns).filter((v) => v > 0);
            soonestReadyMs =
              cooldownValues.length > 0
                ? Math.min(...cooldownValues)
                : DEFAULT_PROVIDER_429_COOLDOWN_MS;
          }
        }
      }
    }
    if (params.signal?.aborted) {
      return {
        upstreamResp: null,
        lastNetworkErr: null,
        provider: null,
        providerTier: 'none',
        upstreamModel: null,
        failoverCount: 0,
        attempts: 0,
        latencyMs: 0,
        routeMs: routeDurationMs(),
        canceled: true,
        errorCode: 'client_canceled',
        providerStatus: null,
        retryable: false,
        retryAfterMs: null,
        cooldownUntilMs: null,
        providerCooldowns: {},
        attemptTrace: [],
        noProvidersConfigured: false,
      };
    }
    if (!candidateProviders.length) {
      const blocked = configured.map((p) => params.breaker.blockedStatus(p, effectiveNowMs));
      const has429 = blocked.includes(429);
      const status = has429 ? 429 : 503;
      const errorCode: CloudChatErrorCode = has429
        ? 'all_providers_cooldown'
        : 'provider_circuit_open';
      const providerCooldowns = params.breaker.getProviderCooldowns(configured, effectiveNowMs);
      const cooldownValues = Object.values(providerCooldowns).filter((v) => v > 0);
      const soonestReadyMs =
        cooldownValues.length > 0
          ? Math.min(...cooldownValues)
          : DEFAULT_PROVIDER_429_COOLDOWN_MS;
      const cooldownUntilMs = effectiveNowMs + soonestReadyMs;
      const retryAfterSec = Math.max(1, Math.ceil(soonestReadyMs / 1000));
      const message = has429
        ? `All AI providers are cooling down after rate limits. Retry in ${retryAfterSec}s.`
        : `All AI provider circuits are temporarily open. Retry in ${retryAfterSec}s.`;
      return {
        upstreamResp: Response.json(
          {
            error: message,
            code: errorCode,
            retryable: true,
            retry_after_ms: soonestReadyMs,
            cooldown_until_ms: cooldownUntilMs,
            provider_cooldowns: providerCooldowns,
          },
          {
            status,
            headers: { 'Retry-After': String(retryAfterSec) },
          },
        ),
        lastNetworkErr: null,
        provider: null,
        providerTier: 'none',
        upstreamModel: null,
        failoverCount: 0,
        attempts: 0,
        latencyMs: 0,
        routeMs: routeDurationMs(),
        errorCode,
        providerStatus: status,
        retryable: true,
        retryAfterMs: soonestReadyMs,
        cooldownUntilMs,
        providerCooldowns,
        attemptTrace: [],
        noProvidersConfigured: false,
      };
    }
  }
  if (candidateProviders.length === 0) {
    // Half-open probe: prefer nvidia_nim fallback first, otherwise try configured list
    candidateProviders = [...configured]
      .sort((a, b) => (a === 'nvidia_nim' ? 1 : b === 'nvidia_nim' ? -1 : 0))
      .reverse();
  }

  // Soft RPM pacing: skip rate-capped providers without draining unused fallback buckets.
  // Capacity scales linearly with configured key count for pooled providers.
  let rateLimitSpillCount = 0;
  if (!isPinned && candidateProviders.length > 1) {
    const withTokens = candidateProviders.filter((p) => {
      const keyCount = Math.max(1, getProviderApiKeysAndPool(p, env).keys.length);
      return rateLimiter.getAvailableTokens(p, nowMs, keyCount) >= 1;
    });
    if (withTokens.length > 0) {
      rateLimitSpillCount = candidateProviders.length - withTokens.length;
      candidateProviders = withTokens;
    }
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
  let transientRetryIdx = 0;
  let lastTimedOut = false;
  let lastCanceled = false;
  let lastErrorCode: CloudChatErrorCode | undefined;
  let lastRetryable: boolean | undefined;
  let lastRetryAfterMs: number | null = null;
  let hadAnyCapableModel = false;
  const effectiveNow = () => params.nowMs ?? Date.now();
  const deep = ['high', 'xhigh', 'max', 'adaptive'].includes(params.effectiveEffort) && canonicalKey !== 'skydive-auto';
  const rapid = Boolean(deepdive) || canonicalKey === 'skydive-auto';
  if (rapid && !isPinned && !overrideModel) {
    // Only re-order providers already allowed by account, admin, quota and breaker.
    if (deepdive) {
      // Preserve the existing initial order. Reorder measured slots only,
      // so an untried route is never assigned a synthetic latency.
      const order: UpstreamProviderId[] = [
        'cloudflare_ai',
        'groq_free',
        'gemini_free',
        'sambanova_free',
        'mistral_free',
        'cerebras_free',
        'zai_free',
        'nvidia_nim',
        'opencode',
      ];
      candidateProviders.sort((a,b)=>order.indexOf(a)-order.indexOf(b));
      const samples = candidateProviders.map((p,i)=>({p,i,ms:params.breaker.rapidLatency(p,!!params.hasImages,effectiveNowMs)}))
        .filter(x=>x.ms!==undefined);
      const sorted = [...samples].sort((a,b)=>a.ms! - b.ms!);
      samples.forEach(({i},j)=>{ candidateProviders[i]=sorted[j].p; });
    } else {
      candidateProviders.sort((a, b) => Number(b === 'gemini_free') - Number(a === 'gemini_free'));
    }
  } else if (
    !rapid &&
    !isPinned &&
    !overrideModel &&
    !routing?.provider_order?.length &&
    candidateProviders.length > 1
  ) {
    // Reorder only measured slots for normal chat so untried default order stays untouched.
    const samples = candidateProviders
      .map((p, i) => ({
        p,
        i,
        ms: params.breaker.generalLatency(p, !!params.hasImages, effectiveNowMs),
      }))
      .filter((x) => x.ms !== undefined);
    if (samples.length >= 2) {
      const sorted = [...samples].sort((a, b) => a.ms! - b.ms!);
      samples.forEach(({ i }, j) => {
        candidateProviders[i] = sorted[j].p;
      });
    }
  }
  if (!isPinned && !overrideModel && candidateProviders.length > 1) {
    const hasActiveLoad = candidateProviders.some((p) => params.breaker.getInFlight(p) > 0);
    if (hasActiveLoad) {
      candidateProviders.sort((a, b) => {
        const aKeys = Math.max(1, getProviderApiKeysAndPool(a, env).keys.length);
        const bKeys = Math.max(1, getProviderApiKeysAndPool(b, env).keys.length);
        return (params.breaker.getInFlight(a) / aKeys) - (params.breaker.getInFlight(b) / bKeys);
      });
    }
  }
  const deadline = Date.now() + (rapid ? 18_000 : deep ? 40_000 : 25_000);
  let lastAttemptWafBlocked = false;
  let failedAttemptCount = 0;
  let allFailedWaf = true;
  const attemptTrace: string[] = [];
  const pushAttemptTrace = (
    provider: UpstreamProviderId,
    model: string,
    statusTag: string,
    elapsedMs: number,
  ) => {
    if (attemptTrace.length < 12) {
      attemptTrace.push(
        `${provider}:${model}:${statusTag}@${Math.max(0, Math.round(elapsedMs))}ms`,
      );
    }
  };

  for (let pIdx = 0; pIdx < candidateProviders.length; pIdx++) {
    const provider = candidateProviders[pIdx];
    const hasMoreProviders = pIdx + 1 < candidateProviders.length;
    const { keys: allKeys, pool } = getProviderApiKeysAndPool(provider, env);
    if (allKeys.length === 0) continue;
    const keyMultiplier = Math.max(1, allKeys.length);
    const candidateKeys = pool ? pool.getCandidateKeys(allKeys, effectiveNowMs) : allKeys;
    if (candidateKeys.length === 0) continue;
    const baseUrl = getProviderBaseUrl(provider, env);
    const defaultModels =
      provider === 'opencode'
        ? resolveOpenCodeModels(params.requestedModel, params.hasImages)
        : provider === 'gemini_free'
          ? resolveGeminiFreeModels(params.requestedModel, params.hasImages)
          : provider === 'cloudflare_ai'
            ? resolveCloudflareAiModels(params.requestedModel, params.hasImages)
            : provider === 'groq_free'
              ? resolveGroqFreeModels(params.requestedModel, params.hasImages)
              : provider === 'cerebras_free'
                ? resolveCerebrasFreeModels(params.requestedModel, params.hasImages)
                : provider === 'sambanova_free'
                  ? resolveSambaNovaFreeModels(params.requestedModel, params.hasImages)
                  : provider === 'mistral_free'
                    ? resolveMistralFreeModels(params.requestedModel, params.hasImages)
                    : provider === 'zai_free'
                      ? resolveZaiFreeModels(params.requestedModel, params.hasImages)
                      : resolveNimFallbackModels(
                    resolveNimUpstreamModel(params.requestedModel, params.hasImages),
                    params.hasImages,
                  );
    const ownCatalog = new Set(catalog[provider]);
    const otherCatalog = new Set(
      ALL_UPSTREAM_PROVIDERS.filter((p) => p !== provider).flatMap((p) => catalog[p]),
    );
    const rawUsableOverride =
      overrideModel && (!otherCatalog.has(overrideModel) || ownCatalog.has(overrideModel))
        ? overrideModel
        : '';
    const overrideIsCapable =
      !rawUsableOverride || isModelCapable(provider, rawUsableOverride, params.hasImages, hasTools);
    if (deepdive && provider === 'zai_free' && hasZaiRestrictedFeature) {
      continue;
    }
    const usableOverride = overrideIsCapable ? rawUsableOverride : '';
    let models =
      isPinned && rawUsableOverride && !overrideIsCapable
        ? []
        : usableOverride
          ? isPinned
            ? [usableOverride]
            : [usableOverride, ...defaultModels.filter((m) => m !== usableOverride)]
          : defaultModels;
    models = models.filter((m) => isModelCapable(provider, m, params.hasImages, hasTools));
    if (models.length === 0) {
      continue;
    }
    hadAnyCapableModel = true;

    const authFailedKeys = new Set<string>();
    const attemptedModels = new Set<string>();
    let providerErroredStatus = 0;
    let providerErrSummary = '';
    let providerRetryAfterMs: number | null = null;
    let providerHitTimeout = false;
    let providerHitWaf = false;

    // One attempt per configured free account per DeepDive turn.
    if (rapid && provider === 'gemini_free' && !usableOverride) {
      models = [...DEEPDIVE_FLASH].filter((m) => isModelCapable(provider, m, params.hasImages, hasTools));
    }
    if (deepdive && provider === 'nvidia_nim' && !usableOverride && params.hasImages) {
      const fastNimVisionOrder = [
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
        'qwen/qwen4-35b-a3b',
      ];
      models = fastNimVisionOrder.filter(
        (m) => models.includes(m) && isModelCapable(provider, m, params.hasImages, hasTools),
      );
    }
    if (
      deepdive &&
      (provider === 'cloudflare_ai' || provider === 'nvidia_nim' || provider === 'gemini_free')
    ) {
      models = models.slice(0, 2);
    } else if (deepdive || (rapid && provider === 'gemini_free')) {
      models = models.slice(0, 1);
    }
    if (models.length === 0) {
      continue;
    }
    if (params.signal?.aborted) {
      lastCanceled = true;
      break;
    }
    if (deadline - Date.now() <= 0) break;
    const preAllowedKeys = candidateKeys.filter((k) => !authFailedKeys.has(k));
    const preUsableKeys = deepdive ? selectDeepDiveKeys(provider, preAllowedKeys) : preAllowedKeys;
    if (preUsableKeys.length === 0) continue;
    // Consume one rateLimiter token per provider attempt slot (never double-charge model fallbacks).
    if (!rateLimiter.tryConsume(provider, effectiveNow(), 1, keyMultiplier)) {
      rateLimitSpillCount++;
      if (!lastResp) {
        lastErrorCode = 'local_rate_limited';
        lastRetryable = true;
        lastRetryAfterMs = 1_000;
        lastResp = Response.json(
          {
            error: providerFailureMessage(429),
            code: 'local_rate_limited',
            retryable: true,
          },
          { status: 429, headers: { 'Retry-After': '1' } },
        );
      }
      continue;
    }
    for (let mIdx = 0; mIdx < models.length; mIdx++) {
      const modelId = models[mIdx];
      const hasMoreModels = mIdx + 1 < models.length;
      if (params.signal?.aborted) {
        lastCanceled = true;
        break;
      }
      const remainingAtModel = deadline - Date.now();
      if (remainingAtModel <= 0) break;
      const allowedKeys = candidateKeys.filter(k => !authFailedKeys.has(k));
      const usableKeys = deepdive ? selectDeepDiveKeys(provider, allowedKeys) : allowedKeys;
      if (usableKeys.length === 0) break;

      const payload =
        provider === 'nvidia_nim'
          ? buildNimUpstreamPayload(providerBody, modelId, params.effectiveEffort)
          : buildOpenAiCompatiblePayload(providerBody, modelId, params.effectiveEffort, provider, { rapid });

      let breakModelLoop = false;
      const iterAttemptedModels = new Set<string>();

      for (let kIdx = 0; kIdx < usableKeys.length; kIdx++) {
        const apiKey = usableKeys[kIdx];
        const hasMoreKeys = kIdx + 1 < usableKeys.length;
        if (params.signal?.aborted) {
          breakModelLoop = true;
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          breakModelLoop = true;
          break;
        }

        attempts += 1;
        const started = performance.now();
        const attemptController = new AbortController();
        const onOuterAbort = () => attemptController.abort(params.signal?.reason);
        if (params.signal) {
          if (params.signal.aborted) {
            breakModelLoop = true;
            break;
          }
          params.signal.addEventListener('abort', onOuterAbort, { once: true });
        }
        const rapidAttemptCapMs = provider === 'gemini_free' ? 8_500 : 6_500;
        const attemptTimeoutMs = Math.min(
          remaining,
          params.firstOutputTimeoutMs ?? Infinity,
          rapid ? rapidAttemptCapMs : deep ? 12_000 : hasMoreProviders ? 5_500 : 8_000,
        );
        const attemptTimer = setTimeout(() => {
          attemptController.abort(new Error(`Upstream attempt timed out after ${attemptTimeoutMs}ms`));
        }, attemptTimeoutMs);
        if (typeof (attemptTimer as any)?.unref === 'function') (attemptTimer as any).unref();
        let keepAbortWired = false;
        let activeModel = modelId;
        pool?.acquireKey(apiKey);
        params.breaker.acquireInFlight(provider);
        let leaseReleased = false;
        const releaseLease = () => {
          if (leaseReleased) return;
          leaseReleased = true;
          pool?.releaseKey(apiKey);
          params.breaker.releaseInFlight(provider);
        };

        try {
          const isVertexKey = provider === 'gemini_free' && isVertexExpressKey(apiKey);
          const wantsStream = params.body.stream === true;
          const useNativeGemini =
            provider === 'gemini_free' && (isVertexKey || (rapid && !env.GEMINI_OPENAI_BASE_URL));
          const endpoint = isVertexKey ? 'vertex/chat' : 'studio/chat';
          if (rapid && provider === 'gemini_free' && !usableOverride) {
            const triedKeyModel = `${endpoint}:${activeModel}`;
            if (missingFlash(params.fetchFn, endpoint, activeModel) || attemptedModels.has(triedKeyModel)) {
              const available = DEEPDIVE_FLASH.find(
                (m) =>
                  !missingFlash(params.fetchFn, endpoint, m) &&
                  !attemptedModels.has(`${endpoint}:${m}`),
              );
              if (!available) {
                if (!providerErroredStatus) {
                  providerErroredStatus = 404;
                  providerErrSummary = 'DeepDive Flash models unavailable (404)';
                }
                breakModelLoop = true;
                break;
              }
              activeModel = available;
            }
            iterAttemptedModels.add(`${endpoint}:${activeModel}`);
          }
          let effortPlan = resolveProviderEffortPlan(provider, activeModel, params.effectiveEffort, { rapid });
          let resp: Response;

          if (useNativeGemini) {
            const vertexCandidates = !isVertexKey || rapid ? [activeModel] : [
              modelId,
              ...VERTEX_EXPRESS_FALLBACK_MODELS.filter((m) => m !== modelId),
            ];
            resp = new Response('Vertex Express model unavailable', { status: 404 });
            for (const vModel of vertexCandidates) {
              activeModel = vModel;
              effortPlan = resolveProviderEffortPlan(provider, activeModel, params.effectiveEffort, { rapid });
              const nativeGeminiBody = openAiChatBodyToGeminiGenerateContent(
                {
                  ...providerBody,
                  ...(deepdive ? { deepdive: true } : {}),
                  reasoning_effort: rapid ? 'off' : params.effectiveEffort,
                },
                { model: vModel },
              );
              const vertexBody = JSON.stringify(nativeGeminiBody);
              let vertexBodyNoThinking: string | null = null;
              const getBodyWithoutThinking = () => {
                if (vertexBodyNoThinking === null) {
                  const clone: Record<string, unknown> = { ...nativeGeminiBody };
                  const gc = clone.generationConfig;
                  if (gc && typeof gc === 'object') {
                    const { thinkingConfig: _drop, ...restCfg } = gc as Record<string, unknown>;
                    if (Object.keys(restCfg).length > 0) clone.generationConfig = restCfg;
                    else delete clone.generationConfig;
                  }
                  vertexBodyNoThinking = JSON.stringify(clone);
                }
                return vertexBodyNoThinking;
              };
              const vertexUrl = buildGeminiGenerateContentUrl(vModel, apiKey, {
                stream: wantsStream,
                env,
              });
              const sendNative = (bodyText: string) =>
                params.fetchFn(vertexUrl, {
                  method: 'POST',
                  headers: {
                    'x-goog-api-key': apiKey,
                    'Content-Type': 'application/json',
                    'User-Agent': 'GeminiMinisCloud/1.7.8',
                    Accept: 'application/json, text/event-stream',
                  },
                  body: bodyText,
                  signal: attemptController.signal,
                });
              resp = await sendNative(vertexBody);
              if ((resp.status === 400 || resp.status === 422) && vertexBody !== getBodyWithoutThinking()) {
                const errText = await resp.clone().text().catch(() => '');
                if (UNSUPPORTED_PARAM_RE.test(errText)) {
                  resp = await sendNative(getBodyWithoutThinking());
                  if (resp.ok) {
                    effortPlan = {
                      requested: params.effectiveEffort,
                      applied: null,
                      status: 'unsupported',
                      reason: 'upstream_rejected_thinking_config',
                    };
                  }
                }
              }
              if (resp.status !== 404) {
                break;
              }
            }
          } else {
            const compatPayload =
              activeModel === modelId ? payload : { ...payload, model: activeModel };
            const sendCompat = (bodyObj: Record<string, unknown>) =>
              params.fetchFn(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${apiKey}`,
                  'Content-Type': 'application/json',
                  'User-Agent': 'GeminiMinisCloud/1.7.8',
                  Accept: 'application/json, text/event-stream',
                  ...(provider === 'opencode' ? { 'X-Title': 'Gemini Bots Studio' } : {}),
                },
                body: JSON.stringify(bodyObj),
                signal: attemptController.signal,
              });
            resp = await sendCompat(compatPayload);
            // Retry once with reasoning/template/stream_options stripped if upstream rejects optional params (e.g. Neon/Medium 400).
            if (
              (resp.status === 400 || resp.status === 422) &&
              (compatPayload.reasoning_effort !== undefined ||
                compatPayload.chat_template_kwargs !== undefined ||
                compatPayload.stream_options !== undefined)
            ) {
              const errBody = await resp.clone().text().catch(() => '');
              if (
                UNSUPPORTED_PARAM_RE.test(errBody) &&
                !isUpstreamWafOrHtmlBlock(resp.status, resp.headers.get('content-type') || '', errBody)
              ) {
                const sanitized: Record<string, unknown> = { ...compatPayload };
                delete sanitized.reasoning_effort;
                delete sanitized.chat_template_kwargs;
                delete sanitized.enable_thinking;
                delete sanitized.clear_thinking;
                if (/stream_options|unknown field|additional properties|unrecognized/i.test(errBody)) {
                  delete sanitized.stream_options;
                }
                resp = await sendCompat(sanitized);
                if (resp.ok) {
                  effortPlan = {
                    requested: params.effectiveEffort,
                    applied: null,
                    status: 'unsupported',
                    reason: 'upstream_rejected_effort_params',
                  };
                }
              }
            }
          }

          if (rapid && provider === 'gemini_free' && resp.status === 404 && !usableOverride) {
            missingFlash(params.fetchFn, endpoint, activeModel, true);
            const next = DEEPDIVE_FLASH.find(m => !missingFlash(params.fetchFn, endpoint, m));
            if (next && !models.includes(next)) models.push(next);
          }
          let checked: CheckedResponse | null = null;
          if (resp.ok) {
            const normalizedResp = useNativeGemini
              ? wantsStream
                ? createVertexSseToOpenAiResponse(resp, activeModel)
                : Response.json(
                    geminiGenerateContentToOpenAiJson(
                      await resp.json().catch(() => ({})),
                      activeModel,
                    ),
                  )
              : resp;
            const idleTimeoutMs = params.streamIdleTimeoutMs
              ?? (rapid ? RAPID_SSE_IDLE_TIMEOUT_MS : DEFAULT_SSE_IDLE_TIMEOUT_MS);
            checked = await checkFirstOutput(
              normalizedResp,
              wantsStream,
              attemptController.signal,
              rapid && params.effectiveEffort === 'off',
              idleTimeoutMs,
              () => {
                releaseLease();
                params.signal?.removeEventListener('abort', onOuterAbort);
              },
            );
          }
          const latencyMs = Math.round(performance.now() - started);
          if (checked?.ok) {
            keepAbortWired = checked.response.headers.get('content-type')?.startsWith('text/event-stream') === true;
            pool?.recordSuccess(apiKey);
            params.breaker.recordSuccess(provider, latencyMs);
            if (!rapid) {
              params.breaker.recordGeneralLatency(provider, !!params.hasImages, latencyMs, effectiveNow(), false);
            }
            if (deepdive) {
              const attemptTs = effectiveNow();
              const hasOtherHealthyKeys =
                pool !== null &&
                allKeys.length > 1 &&
                pool.getCandidateKeys(allKeys, attemptTs, { strict: true }).some((k) => k !== apiKey);
              params.breaker.observeRapid(
                provider,
                !!params.hasImages,
                resp.headers,
                attemptTs,
                latencyMs,
                !hasOtherHealthyKeys,
              );
            }
            return {
              upstreamResp: checked.response,
              lastNetworkErr: null,
              provider,
              providerTier: PROVIDER_PUBLIC_TIER[provider],
              upstreamModel: activeModel,
              failoverCount: Math.max(0, attempts + rateLimitSpillCount - 1),
              attempts,
              latencyMs,
              routeMs: routeDurationMs(latencyMs),
              effortRequested: effortPlan.requested,
              effortApplied: effortPlan.applied,
              effortStatus: effortPlan.status,
              wafBlocked: false,
              timedOut: false,
              canceled: false,
              noProvidersConfigured: false,
            };
          }

          if (checked && !checked.ok) {
            resp = new Response(checked.errorText, { status: checked.status });
          }
          const errPreview = await resp.text().catch(() => '');
          const errContentType = resp.headers.get('content-type') || '';
          const wafBlockedHere = resp.status !== 413 && isUpstreamWafOrHtmlBlock(resp.status, errContentType, errPreview);
          pushAttemptTrace(
            provider,
            activeModel,
            wafBlockedHere ? 'waf' : resp.status === 504 ? 'timeout' : String(resp.status),
            latencyMs,
          );
          failedAttemptCount += 1;
          lastAttemptWafBlocked = wafBlockedHere;
          if (!wafBlockedHere) {
            allFailedWaf = false;
          }
          const bufferedResp = new Response(errPreview, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
          lastResp = bufferedResp;
          lastNetworkErr = null;
          lastProvider = provider;
          lastModel = activeModel;
          lastTimedOut = resp.status === 504;
          lastCanceled = false;
          providerErroredStatus = resp.status;
          providerErrSummary = errPreview || `HTTP ${resp.status}`;
          lastErrorCode = wafBlockedHere
            ? 'upstream_waf_blocked'
            : resp.status === 429
              ? 'provider_rate_limited'
              : resp.status === 504
                ? 'upstream_timeout'
                : [401, 402, 403].includes(resp.status)
                  ? 'provider_auth_failed'
                  : resp.status === 500 || resp.status === 503 || resp.status >= 505
                    ? 'upstream_5xx'
                    : 'provider_unavailable';
          lastRetryable =
            wafBlockedHere ||
            resp.status === 429 ||
            resp.status === 504 ||
            resp.status === 502 ||
            resp.status === 503 ||
            resp.status === 500 ||
            resp.status >= 505 ||
            resp.status === 408;
          const attemptTs = effectiveNow();

          if (wafBlockedHere) {
            // Transient upstream firewall/HTML block: never poison healthy API keys or trip 15m auth breaker.
            providerHitWaf = true;
            providerErroredStatus = 0;
            providerErrSummary = 'Upstream WAF/HTML block';
            breakModelLoop = true;
            break;
          }
          if ([401, 402, 403].includes(resp.status)) {
            pool?.recordFailure(apiKey, resp.status, null, attemptTs);
            authFailedKeys.add(apiKey);
            if (hasMoreKeys) continue;
            breakModelLoop = true;
            break;
          }
          if (resp.status === 429) {
            const parsedDelayMs =
              parseRateLimitDelayMs(resp.headers, attemptTs, MAX_PROVIDER_429_COOLDOWN_MS) ??
              parseRateLimitDelayFromBodyMs(errPreview, MAX_PROVIDER_429_COOLDOWN_MS);
            const isDailyExhausted = isDailyQuotaExhausted(errPreview);
            const keyCooldownMs = isDailyExhausted
              ? DAILY_EXHAUSTION_COOLDOWN_MS
              : (parsedDelayMs ?? DEFAULT_PROVIDER_429_COOLDOWN_MS);
            providerRetryAfterMs = keyCooldownMs;
            lastRetryAfterMs = keyCooldownMs;
            pool?.recordFailure(apiKey, 429, keyCooldownMs, attemptTs);
            if (hasMoreKeys) continue;
            if (deepdive) {
              breakModelLoop = true;
              break;
            }
            if ((hasMoreProviders || hasMoreModels) && !params.signal?.aborted) {
              const delayMs = computeBackoffDelayMs(
                transientRetryIdx,
                resp.headers.get('retry-after'),
                params.backoffOpts,
              );
              transientRetryIdx += 1;
              await sleepWithAbort(delayMs, params.signal);
            }
            if (hasMoreProviders) breakModelLoop = true;
            break;
          }
          if (resp.status === 503) {
            const parsed503DelayMs = parseRetryAfterHeaderMs(resp.headers.get('retry-after'), MAX_PROVIDER_429_COOLDOWN_MS, attemptTs);
            providerRetryAfterMs = parsed503DelayMs;
            lastRetryAfterMs = parsed503DelayMs;
            pool?.recordFailure(apiKey, 503, parsed503DelayMs, attemptTs);
            if (hasMoreKeys && !(deepdive && hasMoreModels)) continue;
            if (!rapid && (hasMoreProviders || hasMoreModels) && !params.signal?.aborted) {
              const delayMs = computeBackoffDelayMs(
                transientRetryIdx,
                resp.headers.get('retry-after'),
                params.backoffOpts,
              );
              transientRetryIdx += 1;
              await sleepWithAbort(delayMs, params.signal);
            }
            break;
          }
          if (resp.status >= 500) {
            pool?.recordFailure(apiKey, resp.status, null, attemptTs);
            if (resp.status === 504 && (rapid || hasMoreProviders)) {
              breakModelLoop = true;
              break;
            }
            if (hasMoreKeys) continue;
            break;
          }
          if ([400, 422].includes(resp.status) && RETRIABLE_ERROR_BODY_RE.test(errPreview)) {
            break;
          }
          if (resp.status === 413) {
            lastErrorCode = 'request_too_large';
            lastRetryable = false;
          } else if (shouldFailoverStatus(resp.status, errPreview, params.hasImages, hasMoreProviders)) {
            break;
          }
          // Non-retriable client error (e.g. malformed messages payload)
          return {
            upstreamResp: bufferedResp,
            lastNetworkErr: null,
            provider,
            providerTier: PROVIDER_PUBLIC_TIER[provider],
            upstreamModel: activeModel,
            failoverCount: Math.max(0, attempts + rateLimitSpillCount - 1),
            attempts,
            latencyMs,
            routeMs: routeDurationMs(latencyMs),
            effortRequested: effortPlan.requested,
            effortApplied: effortPlan.applied,
            effortStatus: effortPlan.status,
            wafBlocked: lastAttemptWafBlocked || (failedAttemptCount > 0 && allFailedWaf),
            timedOut: false,
            canceled: false,
            errorCode: lastErrorCode,
            providerStatus: resp.status,
            retryable: lastRetryable,
            retryAfterMs: lastRetryAfterMs,
            cooldownUntilMs: null,
            providerCooldowns: params.breaker.getProviderCooldowns(configured, attemptTs),
            attemptTrace,
            noProvidersConfigured: false,
          };
        } catch (err) {
          const attemptTs = effectiveNow();
          if (params.signal?.aborted) {
            lastNetworkErr = err;
            lastCanceled = true;
            lastErrorCode = 'client_canceled';
            lastRetryable = false;
            breakModelLoop = true;
            break;
          }
          failedAttemptCount += 1;
          lastAttemptWafBlocked = false;
          allFailedWaf = false;
          lastProvider = provider;
          lastModel = activeModel;
          lastNetworkErr = attemptController.signal.reason ?? err;
          if (attemptController.signal.aborted) {
            pushAttemptTrace(provider, activeModel, 'timeout', Math.round(performance.now() - started));
            pool?.recordFailure(apiKey, 0, null, attemptTs);
            providerErroredStatus = 504;
            providerErrSummary = 'First output timed out';
            providerHitTimeout = true;
            lastTimedOut = true;
            lastErrorCode = 'upstream_timeout';
            lastRetryable = true;
            lastRetryAfterMs = null;
            lastResp = Response.json(
              {
                error: providerFailureMessage(504, 'timeout'),
                code: 'upstream_timeout',
                retryable: true,
              },
              { status: 504 },
            );
            breakModelLoop = true;
            break;
          }
          lastResp = null;
          pushAttemptTrace(provider, activeModel, 'net_err', Math.round(performance.now() - started));
          lastTimedOut = false;
          lastErrorCode = 'upstream_network_error';
          lastRetryable = true;
          lastRetryAfterMs = null;
          pool?.recordFailure(apiKey, 0, null, attemptTs);
          providerErroredStatus = 0;
          providerErrSummary = String((err as any)?.message || err);
          breakModelLoop = true;
          break;
        } finally {
          clearTimeout(attemptTimer);
          if (!keepAbortWired) {
            releaseLease();
            params.signal?.removeEventListener('abort', onOuterAbort);
          }
        }
      }

      for (const triedKey of iterAttemptedModels) attemptedModels.add(triedKey);
      if (breakModelLoop) break;
    }

    const afterProviderTs = effectiveNow();
    if (!params.signal?.aborted) {
      if (providerHitWaf) {
        if (!rapid) {
          params.breaker.recordGeneralLatency(provider, !!params.hasImages, 12_000, afterProviderTs, true);
        }
        params.breaker.recordWafBlock(provider, providerErrSummary, afterProviderTs);
      } else if (providerErroredStatus === 429) {
        if (!rapid) {
          params.breaker.recordGeneralLatency(provider, !!params.hasImages, 12_000, afterProviderTs, true);
        }
        if (pool && allKeys.length > 0) {
          const soonestUntil = pool.getSoonestCooldownUntilMs(allKeys, afterProviderTs);
          if (soonestUntil !== null) {
            params.breaker.recordPoolCooldown(
              provider,
              429,
              providerErrSummary,
              soonestUntil,
              afterProviderTs,
            );
          }
        } else {
          params.breaker.recordFailure(
            provider,
            429,
            providerErrSummary,
            afterProviderTs,
            providerRetryAfterMs,
          );
        }
      } else if ([401, 402, 403].includes(providerErroredStatus)) {
        if (pool && allKeys.length > 0) {
          const soonestUntil = pool.getSoonestCooldownUntilMs(allKeys, afterProviderTs);
          if (soonestUntil !== null) {
            params.breaker.recordFailure(
              provider,
              providerErroredStatus,
              providerErrSummary,
              afterProviderTs,
              providerRetryAfterMs,
            );
          }
        } else {
          params.breaker.recordFailure(
            provider,
            providerErroredStatus,
            providerErrSummary,
            afterProviderTs,
            providerRetryAfterMs,
          );
        }
      } else if (
        providerHitTimeout ||
        providerErroredStatus === 404 ||
        providerErroredStatus >= 500 ||
        (providerErroredStatus === 0 && providerErrSummary)
      ) {
        if (!rapid) {
          params.breaker.recordGeneralLatency(provider, !!params.hasImages, 12_000, afterProviderTs, true);
        }
        params.breaker.recordFailure(
          provider,
          providerErroredStatus,
          providerErrSummary,
          afterProviderTs,
          providerRetryAfterMs,
        );
      }
    }
  }

  const finalTs = effectiveNow();
  const providerCooldowns = params.breaker.getProviderCooldowns(configured, finalTs);

  if (attempts === 0 && !hadAnyCapableModel && !lastCanceled && !params.signal?.aborted && rateLimitSpillCount === 0) {
    const missingCaps: string[] = [];
    if (params.hasImages) missingCaps.push('vision');
    if (hasTools) missingCaps.push('tools');
    if (hasZaiRestrictedFeature && !hasTools) missingCaps.push('structured_output');
    const capMsg = `No available AI model supports the requested capabilities (${missingCaps.join(', ') || 'requested features'}).`;
    return {
      upstreamResp: Response.json(
        { error: capMsg, code: 'unsupported_capability', retryable: false },
        { status: 422 },
      ),
      lastNetworkErr: null,
      provider: lastProvider,
      providerTier: lastProvider ? PROVIDER_PUBLIC_TIER[lastProvider] : 'none',
      upstreamModel: lastModel,
      failoverCount: 0,
      attempts: 0,
      latencyMs: 0,
      routeMs: routeDurationMs(),
      wafBlocked: false,
      timedOut: false,
      canceled: false,
      errorCode: 'unsupported_capability',
      providerStatus: 422,
      retryable: false,
      retryAfterMs: null,
      cooldownUntilMs: null,
      providerCooldowns,
      attemptTrace,
      noProvidersConfigured: false,
    };
  }

  const providerCooldownUntil = lastProvider
    ? params.breaker.getCooldownUntilMs(lastProvider, finalTs)
    : 0;
  const resolvedRetryAfterMs =
    lastErrorCode === 'provider_rate_limited' || lastErrorCode === 'local_rate_limited'
      ? providerCooldownUntil > finalTs
        ? providerCooldownUntil - finalTs
        : lastRetryAfterMs
      : lastRetryAfterMs;
  const resolvedCooldownUntilMs =
    providerCooldownUntil > finalTs
      ? providerCooldownUntil
      : resolvedRetryAfterMs !== null &&
          resolvedRetryAfterMs > 0 &&
          (lastErrorCode === 'provider_rate_limited' || lastErrorCode === 'local_rate_limited')
        ? finalTs + resolvedRetryAfterMs
        : null;

  return {
    upstreamResp: lastResp,
    lastNetworkErr,
    provider: lastProvider,
    providerTier: lastProvider ? PROVIDER_PUBLIC_TIER[lastProvider] : 'none',
    upstreamModel: lastModel,
    failoverCount: Math.max(0, attempts + rateLimitSpillCount - 1),
    attempts,
    latencyMs: 0,
    routeMs: routeDurationMs(),
    wafBlocked: lastAttemptWafBlocked || (failedAttemptCount > 0 && allFailedWaf),
    timedOut: lastTimedOut,
    canceled: lastCanceled || Boolean(params.signal?.aborted),
    errorCode: lastCanceled || params.signal?.aborted ? 'client_canceled' : lastErrorCode,
    providerStatus: lastResp?.status ?? (lastTimedOut ? 504 : null),
    retryable: lastCanceled || params.signal?.aborted ? false : lastRetryable,
    retryAfterMs: resolvedRetryAfterMs,
    cooldownUntilMs: resolvedCooldownUntilMs,
    providerCooldowns,
    attemptTrace,
    noProvidersConfigured: false,
  };
}

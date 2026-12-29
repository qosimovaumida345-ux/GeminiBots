import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Crown,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Zap,
} from 'lucide-react';
import {
  RuntimeApiClient,
  type CloudAdminProviderHealthItem,
  type CloudAdminProviderHealthResponse,
  type CloudAdminRoutingUpdatePayload,
  type UpstreamProviderId,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { TraceExplorerPanel } from './TraceExplorerPanel';
import { useI18n } from '../lib/i18n';

const ALL_PROVIDERS: UpstreamProviderId[] = ['nvidia_nim', 'opencode'];

const PROVIDER_LABELS: Record<UpstreamProviderId, string> = {
  nvidia_nim: 'NVIDIA NIM (Core)',
  gemini_free: 'Gemini Free (Relay)',
  cloudflare_ai: 'Cloudflare AI (Relay)',
  zai_free: 'Z.AI Free (Relay)',
  groq_free: 'Groq Free (Relay)',
  cerebras_free: 'Cerebras Free (Fast)',
  sambanova_free: 'SambaNova Free (Relay)',
  mistral_free: 'Mistral Free (Relay)',
  opencode: 'OpenCode (Relay)',
};

const REMOVED_PROVIDER_MODELS = new Set<string>([
  'zai-org/GLM-5.3',
  'deepseek-ai/DeepSeek-V4.1-Flash',
  'Qwen/Qwen3.8-Flash',
  'zai-org/GLM-5.3-Flash',
]);

const FALLBACK_CATALOG: Record<UpstreamProviderId, string[]> = {
  nvidia_nim: [
    'stepfun-ai/step-5-preview',
    'nvidia/nemotron-3-ultra-550b-a55b',
    'minimaxai/minimax-m3.1-flash',
    'poolside/laguna-xs-2.1',
    'z-ai/glm-5.3-flash',
    'moonshotai/kimi-k3.1-pro',
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
  ],
  gemini_free: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
  cloudflare_ai: ['@cf/google/gemma-4-26b-a4b-it', '@cf/meta/llama-4-scout-17b-16e-instruct'],
  zai_free: ['GLM-4.6V-Flash', 'GLM-4.7-Flash'],
  groq_free: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
  cerebras_free: ['qwen-3.8-27b', 'gpt-oss-120b'],
  sambanova_free: ['gemma-4-31B-it', 'gpt-oss-120b', 'GLM-5.3', 'MiniMax-M3.1-Flash'],
  mistral_free: ['mistral-small-latest', 'pixtral-12b-2409'],
  opencode: [
    'deepseek-v4.1-flash-free',
    'minimax-m3-free',
    'flint-40b-free',
    'nemotron-3.5-lightning-free',
  ],
};

const FALLBACK_PROVIDERS: CloudAdminProviderHealthItem[] = [
  {
    provider: 'nvidia_nim',
    tier: 'tier3-core',
    configured: true,
    state: 'closed',
    opened_until: null,
    last_status: null,
    last_error: null,
    fail_count: 0,
    success_count: 0,
    last_latency_ms: null,
  },
  {
    provider: 'opencode',
    tier: 'tier2-relay',
    configured: true,
    state: 'closed',
    opened_until: null,
    last_status: null,
    last_error: null,
    fail_count: 0,
    success_count: 0,
    last_latency_ms: null,
  },
];

const FALLBACK_STUDIO_MODELS: Array<{ id: string; name: string }> = [
  { id: 'gemini-4-kripton', name: 'Gemini 4 Kripton' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
];

function isSupportedProvider(provider: string): provider is UpstreamProviderId {
  return provider === 'nvidia_nim' || provider === 'opencode';
}

function formatProviderError(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as any;
      const msg =
        parsed?.error?.message ??
        parsed?.message ??
        (typeof parsed?.error === 'string' ? parsed.error : '');
      if (typeof msg === 'string' && msg.trim()) {
        return msg.replace(/\s+/g, ' ').trim();
      }
    } catch {
      // Fallback to raw text below
    }
  }
  return trimmed.replace(/\s+/g, ' ');
}

function sanitizeOverridesForDisabledProviders(
  disabledList: UpstreamProviderId[],
  catalog: Record<UpstreamProviderId, string[]>,
  rawGlobal: string | null | undefined,
  rawPerModel: Record<string, string>,
): { globalModel: string | null; perModel: Record<string, string> } {
  const enabledList = ALL_PROVIDERS.filter((p) => !disabledList.includes(p));
  const enabledModels = new Set(enabledList.flatMap((p) => catalog[p] || []));
  const disabledExclusive = new Set(
    disabledList.flatMap((p) => catalog[p] || []).filter((m) => !enabledModels.has(m)),
  );
  const isAllowed = (m: string) =>
    Boolean(m) && !REMOVED_PROVIDER_MODELS.has(m) && !disabledExclusive.has(m);

  const trimmedGlobal = (rawGlobal || '').trim();
  const nextGlobal = isAllowed(trimmedGlobal) ? trimmedGlobal : null;
  const nextPerModel: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawPerModel)) {
    const trimmedVal = String(v || '').trim();
    if (k && isAllowed(trimmedVal)) {
      nextPerModel[k] = trimmedVal;
    }
  }
  return { globalModel: nextGlobal, perModel: nextPerModel };
}

export interface AdminLiveRoutingPanelProps {
  client: RuntimeApiClient;
  compact?: boolean;
}

function buildCatalogMap(cat?: Record<string, string[]>): Record<UpstreamProviderId, string[]> {
  const out = {} as Record<UpstreamProviderId, string[]>;
  for (const key of Object.keys(FALLBACK_CATALOG) as UpstreamProviderId[]) {
    const serverList = cat?.[key];
    out[key] = Array.isArray(serverList) && serverList.length > 0 ? serverList : FALLBACK_CATALOG[key];
  }
  return out;
}

export const AdminLiveRoutingPanel: React.FC<AdminLiveRoutingPanelProps> = ({
  client,
  compact = false,
}) => {
  const { t } = useI18n();
  const [health, setHealth] = useState<CloudAdminProviderHealthResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const [routingMode, setRoutingMode] = useState<'auto' | 'pinned'>('auto');
  const [pinnedProvider, setPinnedProvider] = useState<UpstreamProviderId>('nvidia_nim');
  const [disabledProviders, setDisabledProviders] = useState<UpstreamProviderId[]>([]);
  const [globalModelOverride, setGlobalModelOverride] = useState<string>('');
  const [customModelOverride, setCustomModelOverride] = useState<string>('');
  const [modelOverrides, setModelOverrides] = useState<Record<string, string>>({});
  const [showPerModelOverrides, setShowPerModelOverrides] = useState(!compact);

  const catalogMap = useMemo<Record<UpstreamProviderId, string[]>>(
    () => buildCatalogMap(health?.catalog),
    [health?.catalog],
  );

  const syncFromResponse = (
    routing?: CloudAdminProviderHealthResponse['routing'],
    cat?: Record<string, string[]>,
  ) => {
    if (!routing) return;
    const effectiveCatalog = buildCatalogMap(cat);
    const nextDisabled = (routing.disabled_providers || []).filter((p): p is UpstreamProviderId =>
      isSupportedProvider(String(p)),
    );
    const nextEnabled = ALL_PROVIDERS.filter((p) => !nextDisabled.includes(p));
    const serverPinned = routing.pinned_provider;
    const validPinned =
      serverPinned && isSupportedProvider(String(serverPinned)) && !nextDisabled.includes(serverPinned)
        ? (serverPinned as UpstreamProviderId)
        : nextEnabled[0] || 'nvidia_nim';

    setRoutingMode(
      routing.mode === 'pinned' && serverPinned && isSupportedProvider(String(serverPinned))
        ? 'pinned'
        : 'auto',
    );
    setPinnedProvider(validPinned);
    setDisabledProviders(nextDisabled);

    const sanitized = sanitizeOverridesForDisabledProviders(
      nextDisabled,
      effectiveCatalog,
      routing.global_model_override,
      routing.model_overrides || {},
    );
    setModelOverrides(sanitized.perModel);

    const knownEnabledCatalogModels = new Set(
      nextEnabled.flatMap((p) => effectiveCatalog[p] || []),
    );
    const rawGlobal = sanitized.globalModel || '';
    if (!rawGlobal) {
      setGlobalModelOverride('');
      setCustomModelOverride('');
    } else if (knownEnabledCatalogModels.has(rawGlobal)) {
      setGlobalModelOverride(rawGlobal);
      setCustomModelOverride('');
    } else {
      setGlobalModelOverride('__custom__');
      setCustomModelOverride(rawGlobal);
    }
  };

  const loadHealth = async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await client.adminGetProviderHealth();
      setHealth(res);
      syncFromResponse(res.routing, res.catalog);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not load Cloud live provider routing state.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadHealth();
  }, [client]);

  const applyRouting = async (patch?: Partial<CloudAdminRoutingUpdatePayload>) => {
    setSaving(true);
    setNotice('');
    setErrorMsg('');
    try {
      const effectiveMode = patch?.mode ?? routingMode;
      const effectivePinned =
        patch?.pinned_provider !== undefined
          ? patch.pinned_provider
          : effectiveMode === 'pinned'
            ? pinnedProvider
            : null;
      const effectiveDisabled = (patch?.disabled_providers ?? disabledProviders).filter(
        (p): p is UpstreamProviderId => isSupportedProvider(String(p)),
      );
      const rawGlobalModel =
        patch?.global_model_override !== undefined
          ? patch.global_model_override
          : globalModelOverride === '__custom__'
            ? customModelOverride.trim() || null
            : globalModelOverride.trim() || null;
      const sanitized = sanitizeOverridesForDisabledProviders(
        effectiveDisabled,
        catalogMap,
        rawGlobalModel,
        patch?.model_overrides ?? modelOverrides,
      );

      const updated = await client.adminUpdateProviderRouting({
        mode: effectiveMode,
        pinned_provider: effectivePinned,
        disabled_providers: effectiveDisabled,
        global_model_override: sanitized.globalModel,
        model_overrides: sanitized.perModel,
        reset_breakers: patch?.reset_breakers ?? true,
      });
      setHealth((prev) => ({
        ok: true,
        providers: updated.providers || prev?.providers || FALLBACK_PROVIDERS,
        client_proof_required: prev?.client_proof_required ?? true,
        routing: updated.routing,
        catalog: updated.catalog ?? prev?.catalog,
        studio_models: updated.studio_models ?? prev?.studio_models,
      }));
      syncFromResponse(updated.routing, updated.catalog ?? health?.catalog);
      setNotice(
        updated.routing.mode === 'pinned'
          ? `Live Cloud routed to ${updated.routing.pinned_provider}${updated.routing.global_model_override ? ` (${updated.routing.global_model_override})` : ''}.`
          : `Live Cloud set to Auto Failover${updated.routing.global_model_override ? ` · Model: ${updated.routing.global_model_override}` : ''}.`,
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not update live provider routing.');
    } finally {
      setSaving(false);
    }
  };

  const providersList = useMemo(() => {
    const raw =
      health?.providers && health.providers.length > 0 ? health.providers : FALLBACK_PROVIDERS;
    const filtered = raw.filter((p) => isSupportedProvider(p.provider));
    return filtered.length > 0 ? filtered : FALLBACK_PROVIDERS;
  }, [health?.providers]);

  const studioModels =
    health?.studio_models && health.studio_models.length > 0
      ? health.studio_models
      : FALLBACK_STUDIO_MODELS;

  const enabledProviders = useMemo(
    () => ALL_PROVIDERS.filter((p) => !disabledProviders.includes(p)),
    [disabledProviders],
  );

  const providerSelectOptions = useMemo(() => {
    const active = enabledProviders.map((p) => ({
      value: p,
      label: PROVIDER_LABELS[p],
    }));
    return active.length > 0
      ? active
      : ALL_PROVIDERS.map((p) => ({
          value: p,
          label: `${PROVIDER_LABELS[p]} (Disabled)`,
        }));
  }, [enabledProviders]);

  const activeCatalogModels = useMemo(() => {
    if (routingMode === 'pinned') {
      if (disabledProviders.includes(pinnedProvider)) return [];
      return catalogMap[pinnedProvider] || [];
    }
    return Array.from(new Set(enabledProviders.flatMap((p) => catalogMap[p] || [])));
  }, [catalogMap, routingMode, pinnedProvider, disabledProviders, enabledProviders]);

  const globalModelOptions = [
    { value: '', label: 'Auto — Match Studio Model' },
    ...activeCatalogModels.map((m) => ({ value: m, label: m })),
    { value: '__custom__', label: 'Custom upstream model ID...' },
  ];

  const perModelOptions = [
    { value: '', label: 'Auto (Default Map)' },
    ...activeCatalogModels.map((m) => ({ value: m, label: m })),
  ];

  return (
    <div
      className="admin-routing-card"
      data-testid="admin-live-routing-card"
      style={{ display: 'grid', gap: 12 }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Crown size={14} color="var(--warn)" />
          <SlidersHorizontal size={14} color="var(--accent-blue)" />
          <strong style={{ fontSize: 13 }}>
            {t('admin.title')}
          </strong>
          <span className={`badge ${routingMode === 'pinned' ? 'ok' : ''}`}>
            {routingMode === 'pinned' ? `Live Pin: ${pinnedProvider}` : 'Auto Failover'}
          </span>
          <span
            className={`badge ${health?.client_proof_required !== false ? 'ok' : 'warn'}`}
            data-testid="admin-client-proof-badge"
          >
            <ShieldCheck size={11} />{' '}
            {health?.client_proof_required === false
              ? 'Client Proof Optional'
              : 'HMAC Client Proof Enforced'}
          </span>
        </div>
        <button
          type="button"
          className="pill-btn"
          data-testid="admin-routing-refresh-btn"
          disabled={loading}
          onClick={() => void loadHealth()}
        >
          <RefreshCw size={12} className={loading ? 'studio-spin' : ''} />
          <span>{t('admin.refresh')}</span>
        </button>
      </div>

      {errorMsg && (
        <div className="admin-routing-error" data-testid="admin-routing-error">
          {errorMsg}
          {/(?:404|cannot get|cannot put|\/v1\/admin)/i.test(errorMsg) && (
            <span style={{ display: 'block', color: 'var(--text-muted)', marginTop: 3 }}>
              Deploy the updated <code>services/cloud</code> build to Render so live{' '}
              <code>/v1/admin/providers/routing</code> routes are active.
            </span>
          )}
        </div>
      )}

      <div className="admin-routing-grid">
        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Routing Mode</span>
          <StudioSelect
            compact
            ariaLabel="Live Routing Mode"
            testId="admin-routing-mode-select"
            value={routingMode}
            onChange={(val) => setRoutingMode(val === 'pinned' ? 'pinned' : 'auto')}
            options={[
              { value: 'auto', label: 'Auto Failover' },
              { value: 'pinned', label: 'Pin Live Provider' },
            ]}
          />
        </div>

        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Live Upstream Provider</span>
          <StudioSelect
            compact
            ariaLabel="Live Upstream Provider"
            testId="admin-routing-provider-select"
            value={pinnedProvider}
            onChange={(val) => {
              if (!isSupportedProvider(val)) return;
              setPinnedProvider(val);
              const nextCatalog = catalogMap[val] || [];
              if (
                globalModelOverride &&
                globalModelOverride !== '__custom__' &&
                !nextCatalog.includes(globalModelOverride)
              ) {
                setGlobalModelOverride('');
              }
            }}
            options={providerSelectOptions}
          />
        </div>

        <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            Global Live Model Override
          </span>
          <StudioSelect
            compact
            ariaLabel="Live Upstream Model"
            testId="admin-routing-model-select"
            value={globalModelOverride}
            onChange={(val) => setGlobalModelOverride(val)}
            options={globalModelOptions}
          />
        </div>
      </div>

      {globalModelOverride === '__custom__' && (
        <input
          type="text"
          className="studio-input"
          data-testid="admin-routing-custom-model-input"
          placeholder="Enter exact upstream model ID (e.g. stepfun-ai/step-5-preview or deepseek-v4.1-flash-free)"
          value={customModelOverride}
          onChange={(e) => setCustomModelOverride(e.target.value)}
        />
      )}

      <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
        <button
          type="button"
          className="pill-btn"
          data-testid="admin-per-model-toggle-btn"
          style={{ justifyContent: 'space-between', width: 'fit-content' }}
          onClick={() => setShowPerModelOverrides((v) => !v)}
        >
          {showPerModelOverrides ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>Per-Model Live Upstream Mapping ({Object.values(modelOverrides).filter(Boolean).length} custom)</span>
        </button>

        {showPerModelOverrides && (
          <div className="admin-per-model-grid" data-testid="admin-per-model-grid">
            {studioModels.map((sm) => (
              <div key={sm.id} className="admin-per-model-row">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                    }}
                    title={sm.name}
                  >
                    {sm.name}
                  </span>
                  <code
                    style={{
                      fontSize: 10.5,
                      color: 'var(--text-subtle)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                      maxWidth: '48%',
                    }}
                    title={sm.id}
                  >
                    {sm.id}
                  </code>
                </div>
                <StudioSelect
                  compact
                  ariaLabel={`Upstream model override for ${sm.name}`}
                  testId={`admin-per-model-select-${sm.id}`}
                  value={
                    activeCatalogModels.includes(modelOverrides[sm.id] || '')
                      ? modelOverrides[sm.id]
                      : ''
                  }
                  onChange={(val) =>
                    setModelOverrides((prev) => {
                      const next = { ...prev };
                      if (!val) delete next[sm.id];
                      else next[sm.id] = val;
                      return next;
                    })
                  }
                  options={perModelOptions}
                />
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="admin-provider-grid">
        {providersList.map((p) => {
          const provId = p.provider as UpstreamProviderId;
          const isPinnedLive = routingMode === 'pinned' && pinnedProvider === provId;
          const isDisabled = disabledProviders.includes(provId);
          const cleanError = p.last_error ? formatProviderError(p.last_error) : '';
          return (
            <div
              key={p.provider}
              className="admin-provider-card"
              data-testid={`admin-provider-card-${p.provider}`}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 12.5 }}>{p.provider}</strong>
                <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                  {isPinnedLive && <span className="badge ok">LIVE PIN</span>}
                  {isDisabled && <span className="badge danger">DISABLED</span>}
                  <span className={`badge ${p.state === 'closed' && p.configured ? 'ok' : 'warn'}`}>
                    {p.configured ? p.state.toUpperCase() : 'NO ENV KEY'}
                  </span>
                </div>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <Activity size={11} />
                <span>Tier: {p.tier}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11.5 }}>
                <span className="num-tabular">OK: {p.success_count}</span>
                <span className="num-tabular">Fails: {p.fail_count}</span>
                {typeof p.last_latency_ms === 'number' && (
                  <span className="num-tabular">{p.last_latency_ms}ms</span>
                )}
              </div>
              {cleanError && (
                <div className="admin-provider-error" title={cleanError}>
                  {cleanError}
                </div>
              )}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                <button
                  type="button"
                  className={`pill-btn ${isPinnedLive ? 'primary' : ''}`}
                  style={{ minHeight: 24, fontSize: 11, padding: '0 8px' }}
                  data-testid={`admin-pin-provider-${p.provider}`}
                  disabled={saving}
                  onClick={() =>
                    void applyRouting({
                      mode: 'pinned',
                      pinned_provider: provId,
                      disabled_providers: disabledProviders.filter((d) => d !== provId),
                      reset_breakers: true,
                    })
                  }
                >
                  {isPinnedLive ? 'Pinned Live' : 'Pin Live'}
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 24, fontSize: 11, padding: '0 8px' }}
                  data-testid={`admin-toggle-provider-${p.provider}`}
                  disabled={saving}
                  onClick={() => {
                    const nextDisabled = isDisabled
                      ? disabledProviders.filter((d) => d !== provId)
                      : [...disabledProviders, provId];
                    const nextEnabled = ALL_PROVIDERS.filter((item) => !nextDisabled.includes(item));
                    if (!isDisabled && pinnedProvider === provId && nextEnabled.length > 0) {
                      setPinnedProvider(nextEnabled[0]);
                    }
                    const cleaned = sanitizeOverridesForDisabledProviders(
                      nextDisabled,
                      catalogMap,
                      globalModelOverride === '__custom__'
                        ? customModelOverride
                        : globalModelOverride,
                      modelOverrides,
                    );
                    setDisabledProviders(nextDisabled);
                    setModelOverrides(cleaned.perModel);
                    if (!cleaned.globalModel) {
                      setGlobalModelOverride('');
                      setCustomModelOverride('');
                    }
                    void applyRouting({
                      mode: isPinnedLive && !isDisabled ? 'auto' : routingMode,
                      pinned_provider:
                        routingMode === 'pinned'
                          ? !isDisabled && pinnedProvider === provId
                            ? null
                            : pinnedProvider
                          : null,
                      disabled_providers: nextDisabled,
                      global_model_override: cleaned.globalModel,
                      model_overrides: cleaned.perModel,
                    });
                  }}
                >
                  {isDisabled ? 'Enable' : 'Disable'}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="pill-btn primary"
            data-testid="admin-routing-save-btn"
            disabled={saving}
            onClick={() => void applyRouting()}
          >
            <Zap size={12} />
            <span>{saving ? 'Applying...' : 'Apply Live Routing'}</span>
          </button>
          <button
            type="button"
            className="pill-btn"
            data-testid="admin-routing-reset-btn"
            disabled={saving}
            onClick={() => {
              setModelOverrides({});
              void applyRouting({
                mode: 'auto',
                pinned_provider: null,
                disabled_providers: [],
                global_model_override: null,
                model_overrides: {},
                reset_breakers: true,
              });
            }}
          >
            Reset to Auto
          </button>
        </div>
        {notice && (
          <span data-testid="admin-routing-notice" style={{ fontSize: 11.5, color: 'var(--ok)' }}>
            {notice}
          </span>
        )}
      </div>

      <TraceExplorerPanel client={client} compact />
    </div>
  );
};

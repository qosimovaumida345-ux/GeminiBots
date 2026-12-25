import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Image as ImageIcon, RefreshCw, Search, Sliders } from 'lucide-react';
import {
  DEFAULT_CREATIVE_TEMPERATURE,
  REASONING_EFFORT_LABELS,
  formatModelDisplayName,
  getDefaultMaxOutputForModel,
  getDefaultReasoningEffortForModel,
  getSupportedReasoningEfforts,
  type CloudAccountInfo,
  type ImageGenHealthInfo,
  type ModelMetadata,
  type ProviderConfig,
  type ReasoningEffortLevel,
  type RuntimeApiClient,
} from '../lib/runtime';
import { AdminLiveRoutingPanel } from './AdminLiveRoutingPanel';
import { ModelBrandLogo, inferModelBrand } from './ModelBrandLogo';
import { StudioSelect } from './StudioSelect';
import { useI18n } from '../lib/i18n';

export type ReasoningEffort = ReasoningEffortLevel;

export interface ModelPreference {
  temperature: number;
  max_tokens: number;
  reasoning_effort?: ReasoningEffort;
  note?: string;
}

interface Props {
  client: RuntimeApiClient;
  providers: ProviderConfig[];
  models: ModelMetadata[];
  selectedProviderId: string;
  selectedModelId: string;
  modelPrefs: Record<string, ModelPreference>;
  cloudAccount?: CloudAccountInfo | null;
  onSaveModelPref: (modelId: string, pref: ModelPreference) => Promise<void>;
  onSelectModel: (providerId: string, modelId: string) => void;
  onReload: () => Promise<void>;
}

const STUDIO_MODEL_DESCRIPTIONS: Record<string, string> = {
  'gemini-4-kripton': 'Flagship frontier model for complex architecture, deep reasoning, and full-repo engineering.',
  'gemini-4-carbon': 'High-precision coding specialist built for multi-file refactors and hard debugging.',
  'gemini-4-neon': 'Fast, balanced workhorse for rapid iteration, UI builds, and daily coding.',
  'gemini-4-argon': 'Compact software-engineering specialist tuned for targeted patches and test suites.',
  'gemini-4-hydrogen': 'Ultra-fast multimodal model with native vision for quick visual tasks and instant edits.',
  'claude-opus-5-5': 'Flagship deep-reasoning and autonomous systems model for multi-agent engineering.',
  'claude-fable-5-2': 'Precision multimodal model for screenshot analysis, UI verification, and creative craft.',
};

const getModelCapabilityBadges = (m: ModelMetadata): string[] => {
  const badges: string[] = [];
  if (m.id === 'gemini-4-kripton' || m.id === 'gemini-4-ultra' || m.id === 'claude-opus-5-5' || m.id === 'gemini-4-apex') {
    badges.push('Flagship');
  }
  if (
    m.supports_vision === true ||
    m.input_modalities?.includes('image') ||
    m.id === 'claude-fable-5-2' ||
    m.id === 'gemini-4-vision' ||
    m.id === 'gemini-4-hydrogen'
  ) {
    badges.push('Vision');
  }
  if (m.id === 'gemini-4-argon' || m.id === 'gemini-4-neon') badges.push('Fast');
  if (m.is_coding_candidate) badges.push('Coding');
  return badges;
};

export const ModelsStudioView: React.FC<Props> = ({
  client,
  providers,
  models,
  selectedProviderId,
  selectedModelId,
  modelPrefs,
  cloudAccount = null,
  onSaveModelPref,
  onSelectModel,
  onReload,
}) => {
  const { t } = useI18n();
  const studioProvider = useMemo(
    () => providers.find((p) => p.id === 'gemini_studio') || null,
    [providers],
  );

  const [statusMsg, setStatusMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'coding' | 'tools' | 'large'>('all');
  const [showByokSection, setShowByokSection] = useState(false);
  const [imageHealth, setImageHealth] = useState<ImageGenHealthInfo | null>(null);

  useEffect(() => {
    let active = true;
    client
      .getImagesHealth()
      .then((h) => {
        if (active) setImageHealth(h);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client]);

  const [customizingModel, setCustomizingModel] = useState<ModelMetadata | null>(null);
  const [tempDraft, setTempDraft] = useState<number>(DEFAULT_CREATIVE_TEMPERATURE);
  const [maxTokDraft, setMaxTokDraft] = useState<number>(65536);
  const [reasoningDraft, setReasoningDraft] = useState<ReasoningEffort>('high');
  const [noteDraft, setNoteDraft] = useState<string>('');

  const verifyConnection = async () => {
    setBusy(true);
    setStatusMsg('');
    try {
      const res = await client.req<{ report: { ok: boolean; discovered_models: number; latency_ms: number } }>(
        '/api/providers/gemini_studio/test',
        { method: 'POST' },
      );
      if (res.report.ok) {
        setStatusMsg(
          `Connected: ${res.report.discovered_models} Studio models ready (${res.report.latency_ms}ms).`,
        );
      } else {
        setStatusMsg('Connection check returned an error.');
      }
      await onReload();
    } catch (err: any) {
      setStatusMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const openCustomize = (m: ModelMetadata) => {
    const existing = modelPrefs[m.id];
    const maxOut = getDefaultMaxOutputForModel(m.id, m);
    const defaultEff = getDefaultReasoningEffortForModel(m.id, m);
    setCustomizingModel(m);
    setTempDraft(existing?.temperature ?? DEFAULT_CREATIVE_TEMPERATURE);
    setMaxTokDraft(existing?.max_tokens ?? maxOut);
    setReasoningDraft(existing?.reasoning_effort ?? defaultEff);
    setNoteDraft(existing?.note || '');
  };

  const saveCustomModelPref = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customizingModel) return;
    await onSaveModelPref(customizingModel.id, {
      temperature: tempDraft,
      max_tokens: maxTokDraft,
      reasoning_effort: reasoningDraft,
      note: noteDraft.trim() || undefined,
    });
    setStatusMsg(
      `Saved parameters for ${formatModelDisplayName(customizingModel.id, customizingModel)} (temperature=${tempDraft}, max_tokens=${maxTokDraft}, reasoning=${reasoningDraft}).`,
    );
    setCustomizingModel(null);
  };

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (m.provider_id !== 'gemini_studio') return false;
      const displayName = formatModelDisplayName(m.id, m);
      if (q && !displayName.toLowerCase().includes(q) && !m.name.toLowerCase().includes(q) && !m.id.toLowerCase().includes(q)) {
        return false;
      }
      if (filterMode === 'coding') return Boolean(m.is_coding_candidate);
      if (filterMode === 'tools') return m.supports_tools === true;
      if (filterMode === 'large') return (m.context_length || 0) >= 1_000_000;
      return true;
    });
  }, [models, searchQuery, filterMode]);

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div>
            <h2 style={{ margin: 0 }}>{t('models.title')}</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              {t('models.subtitle')}
            </p>
          </div>
          <button
            type="button"
            className="pill-btn primary"
            disabled={busy}
            onClick={verifyConnection}
          >
            <RefreshCw size={14} /> Verify Connection
          </button>
        </div>

        {statusMsg && (
          <div className="panel-card" data-testid="provider-status-msg" style={{ fontSize: 13 }}>
            {statusMsg}
          </div>
        )}

        {cloudAccount?.is_admin === true && (
          <AdminLiveRoutingPanel client={client} />
        )}

        {customizingModel && (
          <form className="model-customize-card" onSubmit={saveCustomModelPref}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ModelBrandLogo brand={customizingModel.brand} modelId={customizingModel.id} size={17} />
                <strong>Tune Model: {formatModelDisplayName(customizingModel.id, customizingModel)}</strong>
              </div>
              <span className="badge">{customizingModel.id}</span>
            </div>
            <div className="grid-2">
              <label style={{ display: 'grid', gap: 4 }}>
                <span className="num-tabular" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Temperature: <strong>{tempDraft.toFixed(2)}</strong>
                </span>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={tempDraft}
                  onChange={(e) => setTempDraft(parseFloat(e.target.value))}
                />
              </label>

              <label style={{ display: 'grid', gap: 4 }}>
                <span className="num-tabular" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Max Output Tokens (Default Max: {getDefaultMaxOutputForModel(customizingModel.id, customizingModel).toLocaleString()})
                </span>
                <input
                  type="number"
                  min={512}
                  max={getDefaultMaxOutputForModel(customizingModel.id, customizingModel)}
                  step={512}
                  className="studio-input"
                  value={maxTokDraft}
                  onChange={(e) =>
                    setMaxTokDraft(
                      parseInt(
                        e.target.value || String(getDefaultMaxOutputForModel(customizingModel.id, customizingModel)),
                        10,
                      ),
                    )
                  }
                />
              </label>
            </div>

            <div className="grid-2">
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Reasoning Level</span>
                <StudioSelect
                  ariaLabel="Reasoning Level"
                  testId="model-tune-reasoning-select"
                  value={reasoningDraft}
                  onChange={(val) => setReasoningDraft(val as ReasoningEffort)}
                  options={getSupportedReasoningEfforts(customizingModel.id, customizingModel).map((eff) => ({
                    value: eff,
                    label:
                      eff === 'off'
                        ? 'Off (Instant)'
                        : eff === 'adaptive'
                          ? 'Adaptive (Auto-Scale)'
                          : REASONING_EFFORT_LABELS[eff],
                  }))}
                />
              </label>

              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Role Note (optional)</span>
                <input
                  className="studio-input"
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="e.g. Primary TypeScript and Rust refactoring model"
                />
              </label>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="pill-btn" onClick={() => setCustomizingModel(null)}>
                Cancel
              </button>
              <button type="submit" className="pill-btn primary">
                Save Parameters
              </button>
            </div>
          </form>
        )}

        <div className="panel-card" style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <h3 style={{ margin: 0 }}>Models Catalog ({filteredModels.length})</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ position: 'relative' }}>
                <Search
                  size={14}
                  color="var(--text-muted)"
                  style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)' }}
                />
                <input
                  data-testid="model-search-input"
                  className="studio-input"
                  style={{ paddingLeft: 30, width: 260 }}
                  placeholder="Search Gemini & Claude models..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <div className="tab-bar">
                {(
                  [
                    ['all', 'All'],
                    ['coding', 'Coding'],
                    ['tools', 'Tools'],
                    ['large', '1M Context'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={`tab-btn ${filterMode === k ? 'active' : ''}`}
                    onClick={() => setFilterMode(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {filteredModels.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>No matching Gemini 4 models found.</div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {filteredModels.map((m) => {
                const isSel = m.id === selectedModelId && m.provider_id === selectedProviderId;
                const pref = modelPrefs[m.id];
                const brand = inferModelBrand(m.id, m.brand);
                const maxOutTok = getDefaultMaxOutputForModel(m.id, m);
                const maxOutLabel = maxOutTok >= 1024 ? `${Math.round(maxOutTok / 1024)}K Out` : `${maxOutTok} Out`;
                const effRange = getSupportedReasoningEfforts(m.id, m)
                  .filter((e) => e !== 'adaptive')
                  .map((e) => REASONING_EFFORT_LABELS[e])
                  .join(' / ');
                const ctxLabel =
                  m.context_length && m.context_length >= 1_000_000
                    ? '1M Context'
                    : m.context_length
                      ? `${Math.round(m.context_length / 1000)}K Context`
                      : 'Unknown';
                const displayName = formatModelDisplayName(m.id, m);
                return (
                  <div key={`${m.provider_id}:${m.id}`} className={`model-row ${isSel ? 'active' : ''}`}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <ModelBrandLogo brand={brand} modelId={m.id} size={16} />
                        <strong>{displayName}</strong>
                        <span className="badge">{brand === 'claude' ? 'Claude' : 'Gemini 4'}</span>
                        <span className="badge ok">Ready</span>
                        {getModelCapabilityBadges(m).map((cap) => (
                          <span
                            key={cap}
                            className={`badge ${cap === 'Vision' || cap === 'Flagship' ? 'blue' : ''}`}
                          >
                            {cap}
                          </span>
                        ))}
                        <span className="badge num-tabular">{maxOutLabel}</span>
                        {pref && (
                          <span className="badge">
                            T={pref.temperature.toFixed(1)} &middot; {pref.max_tokens} tok
                            {pref.reasoning_effort ? ` · ${pref.reasoning_effort}` : ''}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                        {STUDIO_MODEL_DESCRIPTIONS[m.id] || displayName} &middot; {ctxLabel} &middot; Reasoning:{' '}
                        {effRange}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <button type="button" className="pill-btn" onClick={() => openCustomize(m)}>
                        <Sliders size={13} /> Configure
                      </button>
                      <button
                        type="button"
                        className="pill-btn primary"
                        onClick={() => onSelectModel(m.provider_id, m.id)}
                      >
                        {isSel ? (
                          <>
                            <CheckCircle2 size={14} /> Selected
                          </>
                        ) : (
                          'Select'
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="panel-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <strong>Studio Models Plan</strong>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              Built-in Gemini 4 and Claude coding engine active across 7 models with automatic cloud failover. Zero external keys required.
            </div>
          </div>
          <span className={`badge ${studioProvider?.has_key ? 'ok' : ''}`}>
            {studioProvider?.has_key ? 'Active' : 'Managed'}
          </span>
        </div>

        <div
          className="panel-card"
          data-testid="models-image-engine-card"
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <ImageIcon size={15} color="var(--text-muted)" />
              <strong>Nano Banana Image Engine</strong>
              <span className="badge">gemini-web-image</span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
              {imageHealth?.quota_note ||
                'Multi-account image generation pool · Basic: 3 images/day · Pro: 20/day · Max: 60/day · Ultra: 200/day · Admin: Unlimited'}
            </div>
          </div>
          <span className={`badge ${imageHealth?.ready ? 'ok' : ''}`}>
            {imageHealth?.direct_configured
              ? 'Direct Key · Ready'
              : imageHealth?.cloud_ready
                ? 'Cloud Managed · Ready'
                : 'Managed'}
          </span>
        </div>

        <div className="panel-card" data-testid="models-byok-section" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <strong>Bring Your Own Key (BYOK) &amp; Local Providers</strong>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                Optional user-owned keys stored locally via DPAPI (zero bundled secrets, zero credentials pre-configured).
              </div>
            </div>
            <button
              type="button"
              className="pill-btn"
              data-testid="models-byok-toggle-btn"
              aria-expanded={showByokSection}
              onClick={() => setShowByokSection((v) => !v)}
            >
              {showByokSection ? 'Hide Adapters' : 'Show Adapters'}
            </button>
          </div>
          {showByokSection && (
            <div style={{ display: 'grid', gap: 8 }} data-testid="models-byok-list">
              {providers
                .filter((p) => p.id !== 'gemini_studio')
                .map((p) => (
                  <div
                    key={p.id}
                    className="model-row"
                    data-testid={`byok-provider-${p.id}`}
                    style={{ alignItems: 'flex-start' }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>{p.name}</strong>
                        <span className="badge">{p.kind}</span>
                        <span className={`badge ${p.has_key ? 'ok' : ''}`}>
                          {!p.requires_key ? 'Local' : p.has_key ? 'Configured' : 'No Key'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                        {p.privacy_note}
                      </div>
                    </div>
                  </div>
                ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

import React, { useMemo, useState } from 'react';
import { CheckCircle2, KeyRound, Plus, RefreshCw, Search, Sliders } from 'lucide-react';
import type { ModelMetadata, ProviderConfig, RuntimeApiClient } from '../lib/runtime';

export interface ModelPreference {
  temperature: number;
  max_tokens: number;
  note?: string;
}

interface Props {
  client: RuntimeApiClient;
  providers: ProviderConfig[];
  models: ModelMetadata[];
  selectedProviderId: string;
  selectedModelId: string;
  modelPrefs: Record<string, ModelPreference>;
  onSaveModelPref: (modelId: string, pref: ModelPreference) => Promise<void>;
  onSelectModel: (providerId: string, modelId: string) => void;
  onReload: () => Promise<void>;
}

export const ModelsStudioView: React.FC<Props> = ({
  client,
  providers,
  models,
  selectedProviderId,
  selectedModelId,
  modelPrefs,
  onSaveModelPref,
  onSelectModel,
  onReload,
}) => {
  const [focusedProviderId, setFocusedProviderId] = useState<string>(
    selectedProviderId || providers[0]?.id || 'openrouter',
  );
  const [keyInput, setKeyInput] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('http://127.0.0.1:11434/v1');
  const [customKind, setCustomKind] = useState('openai_compat');
  const [customKey, setCustomKey] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'coding' | 'tools' | 'large'>('all');
  const [customizingModel, setCustomizingModel] = useState<ModelMetadata | null>(null);
  const [tempDraft, setTempDraft] = useState<number>(0.4);
  const [maxTokDraft, setMaxTokDraft] = useState<number>(4096);
  const [noteDraft, setNoteDraft] = useState<string>('');

  const activeProvider =
    providers.find((p) => p.id === focusedProviderId) || providers[0] || null;

  const saveAndTestKey = async (providerId: string) => {
    setBusy(true);
    setStatusMsg('');
    try {
      const k = keyInput.trim();
      if (k) {
        await client.req(`/api/providers/${providerId}/key`, {
          method: 'POST',
          body: JSON.stringify({ api_key: k }),
        });
        setKeyInput('');
      }
      const res = await client.req<{ report: { ok: boolean; message: string } }>(
        `/api/providers/${providerId}/test`,
        { method: 'POST' },
      );
      setStatusMsg(res.report.message);
      await onReload();
    } catch (err: any) {
      setStatusMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const addCustomProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const created = await client.req<{ provider: ProviderConfig }>('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          name: customName,
          kind: customKind,
          base_url: customUrl,
          api_key: customKey || undefined,
        }),
      });
      setStatusMsg(`Yangi provider qo‘shildi: ${created.provider.name}`);
      setFocusedProviderId(created.provider.id);
      setShowCustomForm(false);
      setCustomName('');
      setCustomKey('');
      await onReload();
    } catch (err: any) {
      setStatusMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  const openCustomize = (m: ModelMetadata) => {
    const existing = modelPrefs[m.id];
    setCustomizingModel(m);
    setTempDraft(existing?.temperature ?? 0.4);
    setMaxTokDraft(existing?.max_tokens ?? Math.min(8192, m.max_output_tokens || 4096));
    setNoteDraft(existing?.note || '');
  };

  const saveCustomModelPref = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customizingModel) return;
    await onSaveModelPref(customizingModel.id, {
      temperature: tempDraft,
      max_tokens: maxTokDraft,
      note: noteDraft.trim() || undefined,
    });
    setStatusMsg(`${customizingModel.name} parametrlari saqlandi (harorat=${tempDraft}, max_tokens=${maxTokDraft}).`);
    setCustomizingModel(null);
  };

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (
        q &&
        !m.name.toLowerCase().includes(q) &&
        !m.id.toLowerCase().includes(q) &&
        !m.provider_id.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (filterMode === 'coding') return Boolean(m.is_coding_candidate);
      if (filterMode === 'tools') return m.supports_tools === true;
      if (filterMode === 'large') return (m.context_length || 0) >= 100000;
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
            <h2 style={{ margin: 0 }}>Modellar va Provayderlar Studiyasi</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Provayderni tanlang, API kalitni DPAPI bilan himoyalab ulang va model parametrlarini moslang.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="pill-btn" onClick={() => setShowCustomForm(!showCustomForm)}>
              <Plus size={14} /> Add your own
            </button>
            <button
              type="button"
              className="pill-btn primary"
              disabled={busy || !activeProvider}
              onClick={() => activeProvider && saveAndTestKey(activeProvider.id)}
            >
              <RefreshCw size={14} /> Katalog yangilash
            </button>
          </div>
        </div>

        {statusMsg && (
          <div className="panel-card" data-testid="provider-status-msg" style={{ fontSize: 13 }}>
            {statusMsg}
          </div>
        )}

        {showCustomForm && (
          <form className="panel-card" onSubmit={addCustomProvider} style={{ display: 'grid', gap: 10 }}>
            <strong>Add your own model manbasi (OpenAI-compat / Ollama / vLLM)</strong>
            <div className="grid-2">
              <input
                className="studio-input"
                placeholder="Nomi (masalan: Mahalliy vLLM)"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                required
              />
              <input
                className="studio-input"
                placeholder="Base URL (https://... yoki http://127.0.0.1:11434/v1)"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                required
              />
              <select
                className="studio-input"
                value={customKind}
                onChange={(e) => setCustomKind(e.target.value)}
              >
                <option value="openai_compat">OpenAI-compatible</option>
                <option value="anthropic">Anthropic</option>
                <option value="gemini_native">Google Gemini Native</option>
                <option value="azure_openai">Azure OpenAI</option>
              </select>
              <input
                type="password"
                className="studio-input"
                placeholder="API Kalit (ixtiyoriy)"
                value={customKey}
                onChange={(e) => setCustomKey(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="pill-btn" onClick={() => setShowCustomForm(false)}>
                Bekor qilish
              </button>
              <button type="submit" className="pill-btn primary" disabled={busy}>
                Qo&apos;shish
              </button>
            </div>
          </form>
        )}

        {/* Master Provider Strip */}
        <div className="provider-strip" role="tablist" aria-label="Provayderlar">
          {providers.map((p) => {
            const active = activeProvider?.id === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`provider-pill-card ${active ? 'active' : ''}`}
                onClick={() => {
                  setFocusedProviderId(p.id);
                  setKeyInput('');
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                  <strong style={{ fontSize: 13 }}>{p.name}</strong>
                  <span
                    className="bot-dot"
                    style={{ background: p.has_key || !p.requires_key ? 'var(--ok)' : 'var(--warn)' }}
                  />
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {p.has_key ? 'Kalit ulangan' : p.status}
                </div>
              </button>
            );
          })}
        </div>

        {/* Focused Single Provider Configuration Card */}
        {activeProvider && (
          <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong style={{ fontSize: 14.5 }}>{activeProvider.name}</strong>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Endpoint: <code>{activeProvider.base_url}</code> &middot; {activeProvider.privacy_note}
                </div>
              </div>
              <span className={`badge ${activeProvider.has_key ? 'ok' : 'warn'}`}>
                {activeProvider.has_key ? 'Tayyor (DPAPI)' : activeProvider.status}
              </span>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="password"
                data-testid={`provider-key-input-${activeProvider.id}`}
                placeholder={
                  activeProvider.requires_key
                    ? 'Yangi API kalit kiriting (Windows DPAPI bilan shifrlanadi)'
                    : 'Kalit talab qilinmaydi (yoki mahalliy token)'
                }
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                className="studio-input"
                style={{ flex: 1, minWidth: 220 }}
              />
              <button
                type="button"
                className="pill-btn primary"
                disabled={busy}
                onClick={() => saveAndTestKey(activeProvider.id)}
              >
                <KeyRound size={14} /> Ulanishni sinash
              </button>
            </div>
          </div>
        )}

        {/* Per-Model Customization Drawer */}
        {customizingModel && (
          <form className="model-customize-card" onSubmit={saveCustomModelPref}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>Modelni moslash: {customizingModel.name}</strong>
              <span className="badge">{customizingModel.id}</span>
            </div>
            <div className="grid-2">
              <label style={{ display: 'grid', gap: 4 }}>
                <span className="num-tabular" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Harorat (Temperature): <strong>{tempDraft.toFixed(2)}</strong>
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
                  Maksimal javob tokenlari (Max Output Tokens)
                </span>
                <input
                  type="number"
                  min={512}
                  max={32768}
                  step={256}
                  className="studio-input"
                  value={maxTokDraft}
                  onChange={(e) => setMaxTokDraft(parseInt(e.target.value || '4096', 10))}
                />
              </label>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Model uchun eslatma / rol (ixtiyoriy)</span>
              <input
                className="studio-input"
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder="Masalan: Asosiy React va Rust tahlili uchun"
              />
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="pill-btn" onClick={() => setCustomizingModel(null)}>
                Bekor qilish
              </button>
              <button type="submit" className="pill-btn primary">
                Sozlamani saqlash
              </button>
            </div>
          </form>
        )}

        {/* Filterable Models Catalog */}
        <div className="panel-card" style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <h3 style={{ margin: 0 }}>Kodlash va Agent Modellari ({filteredModels.length})</h3>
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
                  style={{ paddingLeft: 30, width: 220 }}
                  placeholder="Model qidirish..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <div className="tab-bar">
                {(
                  [
                    ['all', 'Hammasi'],
                    ['coding', 'Kodlash'],
                    ['tools', 'Tools'],
                    ['large', '100K+'],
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
            <div style={{ color: 'var(--text-muted)' }}>
              Mos model topilmadi. Yuqoridagi provayderlardan biriga kalit kiritib &quot;Ulanishni sinash&quot; ni bosing.
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {filteredModels.slice(0, 80).map((m) => {
                const isSel = m.id === selectedModelId && m.provider_id === selectedProviderId;
                const pref = modelPrefs[m.id];
                return (
                  <div key={`${m.provider_id}:${m.id}`} className={`model-row ${isSel ? 'active' : ''}`}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>{m.name}</strong>
                        <span className="badge">{m.provider_id}</span>
                        {pref && (
                          <span className="badge blue">
                            T={pref.temperature.toFixed(1)} &middot; {pref.max_tokens} tok
                          </span>
                        )}
                        {m.coding_badge && (
                          <span className="badge violet">
                            {m.coding_badge.tier} ({Math.round(m.coding_badge.pass_rate * 100)}%, {m.coding_badge.median_ms}ms)
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                        <code>{m.id}</code> &middot; Kontekst:{' '}
                        {m.context_length ? `${Math.round(m.context_length / 1000)}K` : 'Noma‘lum'} &middot; Tools:{' '}
                        {m.supports_tools === null ? 'Noma‘lum' : m.supports_tools ? 'Bor' : 'Yo‘q'}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <button type="button" className="pill-btn" onClick={() => openCustomize(m)}>
                        <Sliders size={13} /> Sozlash
                      </button>
                      <button
                        type="button"
                        className="pill-btn primary"
                        onClick={() => onSelectModel(m.provider_id, m.id)}
                      >
                        {isSel ? (
                          <>
                            <CheckCircle2 size={14} /> Tanlangan
                          </>
                        ) : (
                          'Tanlash'
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

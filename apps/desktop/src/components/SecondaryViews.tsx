import React, { useState } from 'react';
import { RefreshCw, Plus, CheckCircle2, KeyRound, Bot, CalendarClock, Puzzle } from 'lucide-react';
import type { BotProfile, ModelMetadata, ProviderConfig, RuntimeApiClient } from '../lib/runtime';

export const ModelsView: React.FC<{
  client: RuntimeApiClient;
  providers: ProviderConfig[];
  models: ModelMetadata[];
  selectedProviderId: string;
  selectedModelId: string;
  onSelectModel: (providerId: string, modelId: string) => void;
  onReload: () => Promise<void>;
}> = ({ client, providers, models, selectedProviderId, selectedModelId, onSelectModel, onReload }) => {
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('http://127.0.0.1:11434/v1');
  const [customKind, setCustomKind] = useState('openai_compat');
  const [customKey, setCustomKey] = useState('');

  const saveAndTestKey = async (providerId: string) => {
    setBusyId(providerId);
    setStatusMsg('');
    try {
      const k = keyInputs[providerId]?.trim();
      if (k) {
        await client.req(`/api/providers/${providerId}/key`, {
          method: 'POST',
          body: JSON.stringify({ api_key: k }),
        });
      }
      const res = await client.req<{ report: { ok: boolean; message: string } }>(`/api/providers/${providerId}/test`, {
        method: 'POST',
      });
      setStatusMsg(res.report.message);
      await onReload();
    } catch (err: any) {
      setStatusMsg(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const addCustomProvider = async (e: React.FormEvent) => {
    e.preventDefault();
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
      setStatusMsg(`Qo'shildi: ${created.provider.name}`);
      setShowCustomForm(false);
      setCustomName('');
      setCustomKey('');
      await onReload();
    } catch (err: any) {
      setStatusMsg(err.message);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ margin: 0 }}>Modellar va Providerlar</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Keshlangan katalog ochilganda darhol ko&apos;rsatiladi; har bir endpoint ma&apos;lumot qayerga ketishini ochiq ko&apos;rsatadi.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="pill-btn" onClick={() => setShowCustomForm(!showCustomForm)}>
              <Plus size={14} /> Add your own
            </button>
            <button
              type="button"
              className="pill-btn primary"
              onClick={() => saveAndTestKey(selectedProviderId)}
              disabled={busyId !== null}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        {statusMsg && <div className="panel-card" data-testid="provider-status-msg">{statusMsg}</div>}

        {showCustomForm && (
          <form className="panel-card" onSubmit={addCustomProvider} style={{ display: 'grid', gap: 10 }}>
            <strong>Add your own model manbasi</strong>
            <div className="grid-2">
              <input
                placeholder="Nomi (masalan: Mahalliy vLLM)"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                required
                style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}
              />
              <select
                value={customKind}
                onChange={(e) => setCustomKind(e.target.value)}
                style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}
              >
                <option value="openai_compat">OpenAI-compatible</option>
                <option value="anthropic">Anthropic Messages</option>
                <option value="gemini_native">Google Gemini Native</option>
                <option value="azure_openai">Azure OpenAI</option>
              </select>
            </div>
            <input
              placeholder="Base URL (masalan: https://integrate.api.nvidia.com/v1)"
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
              required
              style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}
            />
            <input
              type="password"
              placeholder="API kalit (DPAPI orqali shifrlanadi, ixtiyoriy)"
              value={customKey}
              onChange={(e) => setCustomKey(e.target.value)}
              style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="pill-btn" onClick={() => setShowCustomForm(false)}>Bekor qilish</button>
              <button type="submit" className="pill-btn primary">Saqlash</button>
            </div>
          </form>
        )}

        <div className="grid-2">
          {providers.map((p) => (
            <div key={p.id} className="panel-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong>{p.name}</strong>
                <span className={`badge ${p.status === 'Sinovdan o‘tgan' ? 'ok' : p.has_key || !p.requires_key ? 'blue' : 'warn'}`}>
                  {p.status}
                </span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{p.base_url}</div>
              <div style={{ fontSize: 12, color: 'var(--text-subtle)' }}>{p.privacy_note}</div>
              <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                <input
                  type="password"
                  placeholder={p.has_key ? 'Kalit saqlangan (yangilash uchun yozing)' : p.requires_key ? 'API kalit kiriting' : 'Kalitsiz mahalliy endpoint'}
                  value={keyInputs[p.id] || ''}
                  onChange={(e) => setKeyInputs({ ...keyInputs, [p.id]: e.target.value })}
                  style={{ flex: 1, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border)' }}
                />
                <button
                  type="button"
                  className="pill-btn"
                  disabled={busyId === p.id}
                  onClick={() => saveAndTestKey(p.id)}
                >
                  <KeyRound size={13} /> Sinash
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="panel-card">
          <h3 style={{ marginTop: 0 }}>Kodlash uchun modellar katalogi ({models.length})</h3>
          {models.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>Hali model keshlanmagan. Yuqoridagi provayderlardan biriga kalit kiritib &quot;Sinash&quot; tugmasini bosing.</div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {models.slice(0, 60).map((m) => {
                const isSel = m.id === selectedModelId && m.provider_id === selectedProviderId;
                return (
                  <div
                    key={`${m.provider_id}:${m.id}`}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: 10,
                      borderRadius: 10,
                      border: `1px solid ${isSel ? 'var(--accent-blue)' : 'var(--border)'}`,
                      background: isSel ? 'var(--accent-blue-soft)' : 'var(--bg)',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>{m.name}</strong>
                        <span className="badge">{m.provider_id}</span>
                        {m.historical_only && <span className="badge warn">Katalogdan o&apos;chirilgan (tarixiy)</span>}
                        {m.coding_badge && (
                          <span className="badge violet">
                            {m.coding_badge.tier} ({Math.round(m.coding_badge.pass_rate * 100)}%, {m.coding_badge.median_ms}ms)
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                        ID: <code>{m.id}</code> | Kontekst: {m.context_length ? m.context_length.toLocaleString() : 'Noma‘lum'} | Tools:{' '}
                        {m.supports_tools === null ? 'Noma‘lum' : m.supports_tools ? 'Bor' : 'Yo‘q'} | Manba: {m.source_note}
                      </div>
                    </div>
                    <button type="button" className="pill-btn primary" onClick={() => onSelectModel(m.provider_id, m.id)}>
                      {isSel ? <><CheckCircle2 size={14} /> Tanlangan</> : 'Tanlash'}
                    </button>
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

export const BotsView: React.FC<{
  client: RuntimeApiClient;
  bots: BotProfile[];
  onReload: () => Promise<void>;
}> = ({ client, bots, onReload }) => {
  const [editing, setEditing] = useState<BotProfile | null>(null);

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    await client.req(`/api/bots/${editing.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: editing.name,
        role: editing.role,
        system_prompt: editing.system_prompt,
        model_policy: editing.model_policy,
        enabled_skills: editing.enabled_skills,
      }),
    });
    setEditing(null);
    await onReload();
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <h2 style={{ margin: 0 }}>Botlarim</h2>
        <p style={{ margin: 0, color: 'var(--text-muted)' }}>
          Har bir o&apos;zgartirish yangi versiya yaratadi; eski suhbat va run tarixidagi ko&apos;rsatmalar o&apos;zgarmaydi.
        </p>

        {editing && (
          <form className="panel-card" onSubmit={saveEdit} style={{ display: 'grid', gap: 10 }}>
            <strong>Botni tahrirlash: {editing.name} (v{editing.version} -&gt; v{editing.version + 1})</strong>
            <textarea
              rows={4}
              value={editing.system_prompt}
              onChange={(e) => setEditing({ ...editing, system_prompt: e.target.value })}
              style={{ width: '100%', padding: 10, borderRadius: 10, border: '1px solid var(--border)' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="pill-btn" onClick={() => setEditing(null)}>Bekor qilish</button>
              <button type="submit" className="pill-btn primary">Yangi versiya saqlash</button>
            </div>
          </form>
        )}

        <div className="grid-2">
          {bots.map((b) => (
            <div key={b.id} className="panel-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Bot size={16} color="var(--accent-blue)" />
                  <strong>{b.name}</strong>
                </div>
                <span className="badge">v{b.version} | {b.model_policy}</span>
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{b.system_prompt}</div>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="pill-btn" onClick={() => setEditing(b)}>Tahrirlash</button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export const ExtensionsView: React.FC<{
  client: RuntimeApiClient;
  workspaceRoot: string | null;
}> = ({ client, workspaceRoot }) => {
  const [skills, setSkills] = useState<any[]>([]);
  const [mcpServers, setMcpServers] = useState<any[]>([]);
  const [plugins, setPlugins] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);

  const loadAll = async () => {
    const q = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
    const [s, m, p] = await Promise.all([
      client.req<{ skills: any[] }>(`/api/skills${q}`),
      client.req<{ servers: any[] }>('/api/mcp/servers'),
      client.req<{ plugins: any[] }>('/api/plugins'),
    ]);
    setSkills(s.skills);
    setMcpServers(m.servers);
    setPlugins(p.plugins);
    setLoaded(true);
  };

  if (!loaded) {
    loadAll().catch(() => {});
  }

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>Skills, MCP va Plaginlar</h2>
          <button type="button" className="pill-btn" onClick={loadAll}><Puzzle size={14} /> Yangilash</button>
        </div>
        <div className="panel-card">
          <h3 style={{ marginTop: 0 }}>Skills ({skills.length})</h3>
          {skills.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>Workspace yoki global papkada SKILL.md topilmadi.</div>
          ) : (
            skills.map((s) => (
              <div key={s.id} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
                <strong>{s.name}</strong> <span className="badge">{s.source_scope}</span>{' '}
                {s.active_winner ? <span className="badge ok">Faol</span> : <span className="badge warn">Qaytarilgan nusxa</span>}
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{s.description}</div>
              </div>
            ))
          )}
        </div>
        <div className="panel-card">
          <h3 style={{ marginTop: 0 }}>MCP Serverlar ({mcpServers.length})</h3>
          {mcpServers.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>Hali MCP server ulanmagan (stdio va Streamable HTTP qo&apos;llab-quvvatlanadi).</div>
          ) : (
            mcpServers.map((m) => (
              <div key={m.id}><strong>{m.name}</strong> ({m.transport}): <code>{m.command_or_url}</code></div>
            ))
          )}
        </div>
        <div className="panel-card">
          <h3 style={{ marginTop: 0 }}>Plaginlar ({plugins.length})</h3>
          {plugins.length === 0 ? (
            <div style={{ color: 'var(--text-muted)' }}>Deklarativ plaginlar o&apos;rnatilmagan.</div>
          ) : (
            plugins.map((p) => (
              <div key={p.manifest.id}><strong>{p.manifest.id}</strong> v{p.manifest.version}</div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

export const SchedulesView: React.FC<{ client: RuntimeApiClient; workspaceRoot: string | null }> = ({
  client,
  workspaceRoot,
}) => {
  const [items, setItems] = useState<any[]>([]);
  const [name, setName] = useState('Tonggi tekshiruv');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [tz, setTz] = useState('Asia/Tashkent');
  const [prompt, setPrompt] = useState('Loyiha testlarini ishga tushir va hisobot ber');
  const [misfire, setMisfire] = useState('skip');
  const [loaded, setLoaded] = useState(false);

  const reload = async () => {
    const r = await client.req<{ schedules: any[] }>('/api/schedules');
    setItems(r.schedules);
    setLoaded(true);
  };
  if (!loaded) reload().catch(() => {});

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    await client.req('/api/schedules', {
      method: 'POST',
      body: JSON.stringify({
        name,
        workspace_root: workspaceRoot,
        bot_id: 'bot_koordinator',
        prompt,
        cron_expr: cron,
        timezone: tz,
        misfire_policy: misfire,
      }),
    });
    await reload();
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <h2 style={{ margin: 0 }}>Jadval (Lokal va Cloud)</h2>
        <form className="panel-card" onSubmit={create} style={{ display: 'grid', gap: 10 }}>
          <strong>Yangi lokal jadval yaratish</strong>
          <div className="grid-2">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nomi" style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }} />
            <input value={cron} onChange={(e) => setCron(e.target.value)} placeholder="Cron (0 9 * * 1-5)" style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }} />
            <input value={tz} onChange={(e) => setTz(e.target.value)} placeholder="IANA Timezone" style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }} />
            <select value={misfire} onChange={(e) => setMisfire(e.target.value)} style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}>
              <option value="skip">Noutbuk o&apos;chiq bo&apos;lsa: O&apos;tkazib yuborish</option>
              <option value="run_once">Noutbuk uyg&apos;onganda: Bir marta ishga tushirish</option>
            </select>
          </div>
          <input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Vazifa" style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border)' }} />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Lokal jadvallar Studio ochiq bo&apos;lganda bajariladi.</span>
            <button type="submit" className="pill-btn primary"><CalendarClock size={14} /> Qo&apos;shish</button>
          </div>
        </form>

        {items.map((s) => (
          <div key={s.id} className="panel-card">
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <strong>{s.name}</strong>
              <span className="badge">{s.status} | {s.timezone}</span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 4 }}>
              Keyingi 3 ta vaqt: {(s.next_three_local || []).join(' • ') || 'Noma‘lum'}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

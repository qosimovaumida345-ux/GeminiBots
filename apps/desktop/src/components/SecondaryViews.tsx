import React, { useEffect, useState } from 'react';
import { CalendarClock, Pause, Play, Plus, Puzzle } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';

export const ExtensionsView: React.FC<{
  client: RuntimeApiClient;
  workspaceRoot: string | null;
}> = ({ client, workspaceRoot }) => {
  const [tab, setTab] = useState<'skills' | 'mcp' | 'plugins'>('skills');
  const [skills, setSkills] = useState<any[]>([]);
  const [mcpServers, setMcpServers] = useState<any[]>([]);
  const [plugins, setPlugins] = useState<any[]>([]);

  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState('stdio');
  const [mcpCmdUrl, setMcpCmdUrl] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [notice, setNotice] = useState('');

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
  };

  useEffect(() => {
    loadAll().catch(() => {});
  }, [client, workspaceRoot]);

  const addMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpCmdUrl.trim()) return;
    await client.req('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: mcpName.trim(),
        transport: mcpTransport,
        command_or_url: mcpCmdUrl.trim(),
        args: mcpArgs
          .split(/\s+/)
          .map((x) => x.trim())
          .filter(Boolean),
      }),
    });
    setNotice(`MCP server qo‘shildi: ${mcpName.trim()}`);
    setMcpName('');
    setMcpCmdUrl('');
    setMcpArgs('');
    setShowAddMcp(false);
    await loadAll();
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ margin: 0 }}>Skills, MCP va Plaginlar</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Workspace va global kengaytmalar, Model Context Protocol serverlari va deklarativ plaginlar.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div className="tab-bar" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'skills'}
                className={`tab-btn ${tab === 'skills' ? 'active' : ''}`}
                onClick={() => setTab('skills')}
              >
                Skills ({skills.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'mcp'}
                className={`tab-btn ${tab === 'mcp' ? 'active' : ''}`}
                onClick={() => setTab('mcp')}
              >
                MCP ({mcpServers.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'plugins'}
                className={`tab-btn ${tab === 'plugins' ? 'active' : ''}`}
                onClick={() => setTab('plugins')}
              >
                Plaginlar ({plugins.length})
              </button>
            </div>
            <button type="button" className="pill-btn" onClick={() => loadAll()}>
              <Puzzle size={14} /> Yangilash
            </button>
          </div>
        </div>

        {notice && <div className="panel-card" style={{ fontSize: 12.5, color: 'var(--ok)' }}>{notice}</div>}

        {tab === 'skills' && (
          <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0 }}>SKILL.md Ro&apos;yxati ({skills.length})</h3>
            {skills.length === 0 ? (
              <div style={{ color: 'var(--text-muted)' }}>
                Workspace (<code>.gemini/skills/</code>) yoki global papkada <code>SKILL.md</code> topilmadi.
              </div>
            ) : (
              skills.map((s) => (
                <div key={s.id} style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{s.name}</strong>
                    <span className="badge">{s.source_scope}</span>
                    {s.active_winner ? (
                      <span className="badge ok">Faol</span>
                    ) : (
                      <span className="badge warn">Qaytarilgan nusxa</span>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>{s.description}</div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'mcp' && (
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="pill-btn primary" onClick={() => setShowAddMcp(!showAddMcp)}>
                <Plus size={14} /> MCP server qo&apos;shish
              </button>
            </div>

            {showAddMcp && (
              <form className="panel-card" onSubmit={addMcpServer} style={{ display: 'grid', gap: 10 }}>
                <strong>Yangi MCP Server (stdio / Streamable HTTP)</strong>
                <div className="grid-2">
                  <input
                    className="studio-input"
                    placeholder="Server nomi (masalan: postgres-local)"
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    required
                  />
                  <select
                    className="studio-input"
                    value={mcpTransport}
                    onChange={(e) => setMcpTransport(e.target.value)}
                  >
                    <option value="stdio">stdio (mahalliy buyruq)</option>
                    <option value="streamable_http">Streamable HTTP URL</option>
                  </select>
                  <input
                    className="studio-input"
                    placeholder={mcpTransport === 'stdio' ? 'Buyruq (masalan: npx)' : 'https://.../mcp'}
                    value={mcpCmdUrl}
                    onChange={(e) => setMcpCmdUrl(e.target.value)}
                    required
                  />
                  <input
                    className="studio-input"
                    placeholder="Argumentlar (bo'sh joy bilan, ixtiyoriy)"
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="pill-btn" onClick={() => setShowAddMcp(false)}>
                    Bekor qilish
                  </button>
                  <button type="submit" className="pill-btn primary">
                    Saqlash
                  </button>
                </div>
              </form>
            )}

            <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
              <h3 style={{ margin: 0 }}>Ulangan MCP Serverlar ({mcpServers.length})</h3>
              {mcpServers.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>
                  Hali MCP server ulanmagan (stdio va Streamable HTTP qo&apos;llab-quvvatlanadi).
                </div>
              ) : (
                mcpServers.map((m) => (
                  <div
                    key={m.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '8px 0',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <div>
                      <strong>{m.name}</strong> <span className="badge">{m.transport}</span>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                        <code>{m.command_or_url}</code>
                      </div>
                    </div>
                    <span className={`badge ${m.enabled ? 'ok' : 'warn'}`}>{m.enabled ? 'Faol' : 'O‘chiq'}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'plugins' && (
          <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0 }}>Deklarativ Plaginlar ({plugins.length})</h3>
            {plugins.length === 0 ? (
              <div style={{ color: 'var(--text-muted)' }}>Deklarativ plaginlar o&apos;rnatilmagan.</div>
            ) : (
              plugins.map((p) => (
                <div key={p.manifest.id} style={{ padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
                  <strong>{p.manifest.id}</strong> <span className="badge">v{p.manifest.version}</span>
                </div>
              ))
            )}
          </div>
        )}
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

  const reload = async () => {
    const r = await client.req<{ schedules: any[] }>('/api/schedules');
    setItems(r.schedules);
  };

  useEffect(() => {
    reload().catch(() => {});
  }, [client]);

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

  const togglePause = async (id: string) => {
    await client.req(`/api/schedules/${id}/pause`, { method: 'POST' });
    await reload();
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <h2 style={{ margin: 0 }}>Jadval (Lokal Avtomatizatsiya)</h2>
        <form className="panel-card" onSubmit={create} style={{ display: 'grid', gap: 10 }}>
          <strong>Yangi lokal jadval yaratish</strong>
          <div className="grid-2">
            <input className="studio-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nomi" />
            <input className="studio-input" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="Cron (0 9 * * 1-5)" />
            <input className="studio-input" value={tz} onChange={(e) => setTz(e.target.value)} placeholder="IANA Timezone" />
            <select className="studio-input" value={misfire} onChange={(e) => setMisfire(e.target.value)}>
              <option value="skip">Noutbuk o&apos;chiq bo&apos;lsa: O&apos;tkazib yuborish</option>
              <option value="run_once">Noutbuk uyg&apos;onganda: Bir marta ishga tushirish</option>
            </select>
          </div>
          <input className="studio-input" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Vazifa" />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Lokal jadvallar Studio ochiq bo&apos;lganda bajariladi.</span>
            <button type="submit" className="pill-btn primary">
              <CalendarClock size={14} /> Qo&apos;shish
            </button>
          </div>
        </form>

        {items.map((s) => (
          <div key={s.id} className="panel-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong>{s.name}</strong>
                <span className={`badge ${s.status === 'active' ? 'ok' : 'warn'}`}>
                  {s.status} &middot; {s.timezone}
                </span>
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 4 }}>
                Keyingi 3 ta vaqt: {(s.next_three_local || []).join(' • ') || 'Noma‘lum'}
              </div>
            </div>
            <button type="button" className="pill-btn" onClick={() => togglePause(s.id)}>
              {s.status === 'active' ? (
                <>
                  <Pause size={13} /> Pauza
                </>
              ) : (
                <>
                  <Play size={13} /> Davom etish
                </>
              )}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};

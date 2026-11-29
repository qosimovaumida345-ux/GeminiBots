import React, { useEffect, useState } from 'react';
import { CalendarClock, Pause, Play, Plus, Puzzle } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';
import { StudioSelect } from './StudioSelect';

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
    setNotice(`MCP server added: ${mcpName.trim()}`);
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
            <h2 style={{ margin: 0 }}>Skills, MCP &amp; Plugins</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Workspace and global skills, Model Context Protocol servers, and declarative plugins.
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
                Plugins ({plugins.length})
              </button>
            </div>
            <button type="button" className="pill-btn" onClick={() => loadAll()}>
              <Puzzle size={14} /> Refresh
            </button>
          </div>
        </div>

        {notice && <div className="panel-card" style={{ fontSize: 12.5, color: 'var(--ok)' }}>{notice}</div>}

        {tab === 'skills' && (
          <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0 }}>SKILL.md Catalog ({skills.length})</h3>
            {skills.length === 0 ? (
              <div style={{ color: 'var(--text-muted)' }}>
                No <code>SKILL.md</code> found in workspace (<code>.gemini/skills/</code>) or global skills directory.
              </div>
            ) : (
              skills.map((s) => (
                <div key={s.id} style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{s.name}</strong>
                    <span className="badge">{s.source_scope}</span>
                    {s.active_winner ? (
                      <span className="badge ok">Active</span>
                    ) : (
                      <span className="badge warn">Shadowed</span>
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
                <Plus size={14} /> Add MCP Server
              </button>
            </div>

            {showAddMcp && (
              <form className="panel-card" onSubmit={addMcpServer} style={{ display: 'grid', gap: 10 }}>
                <strong>New MCP Server (stdio / Streamable HTTP)</strong>
                <div className="grid-2">
                  <input
                    className="studio-input"
                    placeholder="Server name (e.g. postgres-local)"
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    required
                  />
                  <StudioSelect
                    ariaLabel="MCP Transport"
                    value={mcpTransport}
                    onChange={setMcpTransport}
                    options={[
                      { value: 'stdio', label: 'stdio (local command)' },
                      { value: 'streamable_http', label: 'Streamable HTTP URL' },
                    ]}
                  />
                  <input
                    className="studio-input"
                    placeholder={mcpTransport === 'stdio' ? 'Command (e.g. npx)' : 'https://.../mcp'}
                    value={mcpCmdUrl}
                    onChange={(e) => setMcpCmdUrl(e.target.value)}
                    required
                  />
                  <input
                    className="studio-input"
                    placeholder="Arguments (space-separated, optional)"
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="pill-btn" onClick={() => setShowAddMcp(false)}>
                    Cancel
                  </button>
                  <button type="submit" className="pill-btn primary">
                    Save
                  </button>
                </div>
              </form>
            )}

            <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
              <h3 style={{ margin: 0 }}>Connected MCP Servers ({mcpServers.length})</h3>
              {mcpServers.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>
                  No MCP servers configured yet (supports stdio and Streamable HTTP).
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
                    <span className={`badge ${m.enabled ? 'ok' : 'warn'}`}>{m.enabled ? 'Enabled' : 'Disabled'}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'plugins' && (
          <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0 }}>Declarative Plugins ({plugins.length})</h3>
            {plugins.length === 0 ? (
              <div style={{ color: 'var(--text-muted)' }}>No plugins installed yet.</div>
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
  const [name, setName] = useState('Morning Check');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [tz, setTz] = useState('UTC');
  const [prompt, setPrompt] = useState('Run project test suite and summarize any failures');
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
        <h2 style={{ margin: 0 }}>Schedules (Local Automation)</h2>
        <form className="panel-card" onSubmit={create} style={{ display: 'grid', gap: 10 }}>
          <strong>Create Local Schedule</strong>
          <div className="grid-2">
            <input className="studio-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" />
            <input className="studio-input" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="Cron (0 9 * * 1-5)" />
            <input className="studio-input" value={tz} onChange={(e) => setTz(e.target.value)} placeholder="IANA Timezone" />
            <StudioSelect
              ariaLabel="Misfire Policy"
              value={misfire}
              onChange={setMisfire}
              options={[
                { value: 'skip', label: 'When asleep: Skip missed slot' },
                { value: 'run_once', label: 'When awake: Run once' },
              ]}
            />
          </div>
          <input className="studio-input" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Task prompt" />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Local schedules execute while Studio is running.</span>
            <button type="submit" className="pill-btn primary">
              <CalendarClock size={14} /> Create Schedule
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
                Next 3 runs: {(s.next_three_local || []).join(' • ') || 'Unknown'}
              </div>
            </div>
            <button type="button" className="pill-btn" onClick={() => togglePause(s.id)}>
              {s.status === 'active' ? (
                <>
                  <Pause size={13} /> Pause
                </>
              ) : (
                <>
                  <Play size={13} /> Resume
                </>
              )}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};

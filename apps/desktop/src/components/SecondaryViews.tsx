import React, { useEffect, useState } from 'react';
import {
  CalendarClock,
  ExternalLink,
  Globe,
  Pause,
  Play,
  Plus,
  Puzzle,
  RotateCw,
  Search,
  Send,
  Trash2,
} from 'lucide-react';
import {
  ConnectorPreset,
  FreeApiCallResult,
  FreePublicApiEntry,
  HttpRequestInput,
  HttpRequestResult,
  RuntimeApiClient,
  restartDesktopApp,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';

export const FREE_API_TESTER_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] as const;
export type FreeApiTesterMethod = (typeof FREE_API_TESTER_METHODS)[number];

export function buildCustomHttpRequestPayload(params: {
  workspaceRoot: string | null;
  method: string;
  url: string;
  headersJson: string;
  bodyText: string;
  confirmed?: boolean;
}): { ok: true; payload: HttpRequestInput } | { ok: false; error: string } {
  const cleanUrl = params.url.trim();
  if (!cleanUrl) {
    return { ok: false, error: 'Enter a target HTTP/HTTPS URL.' };
  }
  const parsedHeaders: Record<string, string> = {};
  if (params.headersJson.trim()) {
    let rawHeaders: unknown;
    try {
      rawHeaders = JSON.parse(params.headersJson);
    } catch {
      return {
        ok: false,
        error: 'Headers must be a valid JSON object (e.g. {"Authorization": "Bearer ..."}).',
      };
    }
    if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      return { ok: false, error: 'Headers JSON must be a key/value object.' };
    }
    for (const [k, v] of Object.entries(rawHeaders)) {
      parsedHeaders[String(k)] = String(v);
    }
  }
  const upperMethod = params.method.toUpperCase();
  let jsonBody: unknown = undefined;
  let bodyText: string | undefined = undefined;
  if (params.bodyText.trim() && upperMethod !== 'GET') {
    try {
      jsonBody = JSON.parse(params.bodyText);
    } catch {
      bodyText = params.bodyText;
    }
  }
  return {
    ok: true,
    payload: {
      workspace_root: params.workspaceRoot || undefined,
      method: upperMethod,
      url: cleanUrl,
      headers: parsedHeaders,
      json_body: jsonBody,
      body_text: bodyText,
      confirmed: Boolean(params.confirmed),
    },
  };
}

const CODEX_SKILL_STARTERS = [
  {
    name: 'code-reviewer',
    description: 'Strict senior code review checking bugs, security, performance, and test coverage.',
    instructions:
      '# Code Reviewer\n\nReview changed files carefully for correctness, edge cases, injection/SSRF risks, race conditions, and missing tests.\nAlways run existing checks before approving.',
  },
  {
    name: 'browser-qa',
    description: 'End-to-end Playwright visual QA, console/network audit, and responsive verification.',
    instructions:
      '# Browser QA\n\nUse browser_run or computer_use to load the UI, verify layout across desktop/mobile widths, inspect console errors, and test user interactions.',
  },
  {
    name: 'free-api-integrator',
    description: 'Discover keyless public APIs from the 1,151 catalog and wire live REST integrations.',
    instructions:
      '# Free API Integrator\n\n1. Search endpoints with free_api_search.\n2. Verify live JSON responses with free_api_request.\n3. Implement typed client wrappers with clean error handling.',
  },
];

export const ExtensionsView: React.FC<{
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  initialTab?: 'skills' | 'mcp' | 'free_apis' | 'plugins';
}> = ({ client, workspaceRoot, initialTab = 'skills' }) => {
  const [tab, setTab] = useState<'skills' | 'mcp' | 'free_apis' | 'plugins'>(initialTab);
  const [skills, setSkills] = useState<any[]>([]);
  const [mcpServers, setMcpServers] = useState<any[]>([]);
  const [presets, setPresets] = useState<ConnectorPreset[]>([]);
  const [plugins, setPlugins] = useState<any[]>([]);

  const [showAddSkill, setShowAddSkill] = useState(false);
  const [skillScope, setSkillScope] = useState<'global' | 'workspace'>('global');
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillInstructions, setSkillInstructions] = useState('');

  const [showAddMcp, setShowAddMcp] = useState(false);
  const [showImportMcpJson, setShowImportMcpJson] = useState(false);
  const [mcpJsonText, setMcpJsonText] = useState('');
  const [mcpJsonBusy, setMcpJsonBusy] = useState(false);
  const [mcpJsonError, setMcpJsonError] = useState('');
  const [reconnectingMcpId, setReconnectingMcpId] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState('stdio');
  const [mcpCmdUrl, setMcpCmdUrl] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');

  const [apiQuery, setApiQuery] = useState('');
  const [apiCategory, setApiCategory] = useState('All');
  const [apiCatalogTotal, setApiCatalogTotal] = useState(0);
  const [apiMatchedTotal, setApiMatchedTotal] = useState(0);
  const [apiCategories, setApiCategories] = useState<{ name: string; count: number }[]>([]);
  const [freeApis, setFreeApis] = useState<FreePublicApiEntry[]>([]);
  const [testingUrl, setTestingUrl] = useState<string | null>(null);
  const [apiTestResult, setApiTestResult] = useState<FreeApiCallResult | null>(null);

  const [customApiMethod, setCustomApiMethod] = useState<FreeApiTesterMethod>('GET');
  const [customApiUrl, setCustomApiUrl] = useState('http://127.0.0.1:43111/healthz');
  const [customApiHeaders, setCustomApiHeaders] = useState('{}');
  const [customApiBody, setCustomApiBody] = useState('');
  const [customApiBusy, setCustomApiBusy] = useState(false);
  const [customApiError, setCustomApiError] = useState('');
  const [customApiNeedsConfirm, setCustomApiNeedsConfirm] = useState(false);
  const [customApiResult, setCustomApiResult] = useState<HttpRequestResult | null>(null);

  const [notice, setNotice] = useState('');
  const [needsRestart, setNeedsRestart] = useState(false);

  const loadAll = async () => {
    const q = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
    const [s, m, p, c] = await Promise.all([
      client.req<{ skills: any[] }>(`/api/skills${q}`),
      client.req<{ servers: any[] }>('/api/mcp/servers'),
      client.req<{ plugins: any[] }>('/api/plugins'),
      client.getConnectorPresets().catch(() => ({ presets: [] })),
    ]);
    setSkills(s.skills);
    setMcpServers(m.servers);
    setPlugins(p.plugins);
    setPresets(c.presets || []);
  };

  const loadFreeApis = async (q = apiQuery, cat = apiCategory) => {
    const res = await client.searchFreeApis(q, cat, 40);
    setApiCatalogTotal(res.total_catalog);
    setApiMatchedTotal(res.matched_total);
    setApiCategories(res.categories || []);
    setFreeApis(res.apis || []);
  };

  useEffect(() => {
    loadAll().catch(() => {});
    loadFreeApis('', 'All').catch(() => {});
  }, [client, workspaceRoot]);

  const handleInstallSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!skillName.trim()) return;
    await client.installSkill({
      scope: skillScope,
      workspace_root: workspaceRoot,
      name: skillName.trim(),
      description: skillDesc.trim() || `${skillName.trim()} Codex skill`,
      instructions: skillInstructions.trim() || `# ${skillName.trim()}\n\nFollow standard project verification steps.`,
    });
    setNotice(`Installed SKILL.md: ${skillName.trim()}`);
    setNeedsRestart(true);
    setSkillName('');
    setSkillDesc('');
    setSkillInstructions('');
    setShowAddSkill(false);
    await loadAll();
  };

  const installStarterSkill = async (starter: (typeof CODEX_SKILL_STARTERS)[number]) => {
    await client.installSkill({
      scope: workspaceRoot ? skillScope : 'global',
      workspace_root: workspaceRoot,
      name: starter.name,
      description: starter.description,
      instructions: starter.instructions,
    });
    setNotice(`Installed starter skill: ${starter.name}`);
    setNeedsRestart(true);
    await loadAll();
  };

  const handleDeleteSkill = async (sourcePath: string, name: string) => {
    await client.deleteSkill(sourcePath);
    setNotice(`Removed skill: ${name}`);
    await loadAll();
  };

  const addMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpCmdUrl.trim()) return;
    const res = await client.req<{
      ok: boolean;
      connected?: boolean;
      tools_count?: number;
      last_status?: string;
    }>('/api/mcp/servers', {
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
    const statusLabel = res.last_status || (res.connected ? `Connected (${res.tools_count ?? 0} tools)` : 'Saved');
    setNotice(`MCP connector ${mcpName.trim()}: ${statusLabel}`);
    setMcpName('');
    setMcpCmdUrl('');
    setMcpArgs('');
    setShowAddMcp(false);
    await loadAll();
  };

  const handleImportMcpJson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpJsonText.trim()) return;
    setMcpJsonBusy(true);
    setMcpJsonError('');
    try {
      const res = await client.importMcpJson(mcpJsonText);
      const summary = (res.imported || [])
        .map((s) => `${s.name}: ${s.status}`)
        .join(' · ');
      setNotice(summary ? `Imported MCP JSON — ${summary}` : 'Imported MCP JSON.');
      setMcpJsonText('');
      setShowImportMcpJson(false);
      await loadAll();
    } catch (err: any) {
      setMcpJsonError(err?.message || String(err));
    } finally {
      setMcpJsonBusy(false);
    }
  };

  const handleReconnectMcp = async (id: string, name: string) => {
    setReconnectingMcpId(id);
    try {
      const res = await client.reconnectMcpServer(id);
      setNotice(
        res.connected
          ? `${name}: Connected (${res.tools_count} tools)`
          : `${name}: ${res.last_status || res.error || 'Connection failed'}`
      );
      await loadAll();
    } catch (err: any) {
      setNotice(`${name}: ${err?.message || String(err)}`);
    } finally {
      setReconnectingMcpId(null);
    }
  };

  const installPresetConnector = async (preset: ConnectorPreset) => {
    await client.req('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: preset.name,
        transport: preset.transport,
        command_or_url: preset.command_or_url,
        args: preset.args,
      }),
    });
    setNotice(`Installed connector: ${preset.name}`);
    await loadAll();
  };

  const handleToggleMcp = async (id: string, nextEnabled: boolean) => {
    await client.toggleMcpServer(id, nextEnabled);
    await loadAll();
  };

  const handleDeleteMcp = async (id: string, name: string) => {
    await client.deleteMcpServer(id);
    setNotice(`Removed connector: ${name}`);
    await loadAll();
  };

  const handleTestApi = async (entry: FreePublicApiEntry) => {
    setTestingUrl(entry.url);
    setApiTestResult(null);
    try {
      const res = await client.testFreeApi({ url: entry.url, method: 'GET' });
      setApiTestResult(res.result);
    } catch (err: any) {
      setNotice(`API probe note (${entry.name}): ${err?.message || 'Probe failed'}`);
    } finally {
      setTestingUrl(null);
    }
  };

  const handleSendCustomApi = async (confirmed = false) => {
    setCustomApiError('');
    setCustomApiNeedsConfirm(false);
    const built = buildCustomHttpRequestPayload({
      workspaceRoot,
      method: customApiMethod,
      url: customApiUrl,
      headersJson: customApiHeaders,
      bodyText: customApiBody,
      confirmed,
    });
    if (!built.ok) {
      setCustomApiError(built.error);
      return;
    }
    setCustomApiBusy(true);
    try {
      const res = await client.sendHttpRequest(built.payload);
      setCustomApiResult(res);
    } catch (err: any) {
      const msg = err?.message || 'HTTP request failed';
      if (err?.requires_confirmation || /confirmed:\s*true|explicit confirmation/i.test(msg)) {
        setCustomApiNeedsConfirm(true);
      }
      setCustomApiError(msg);
    } finally {
      setCustomApiBusy(false);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ margin: 0 }}>Skills, Connectors &amp; Free APIs</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Codex-compatible skills, 1-click MCP connectors, and {apiCatalogTotal || 1151} keyless public REST APIs.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="tab-bar" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'skills'}
                className={`tab-btn ${tab === 'skills' ? 'active' : ''}`}
                onClick={() => setTab('skills')}
                data-testid="ext-tab-skills"
              >
                Skills ({skills.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'mcp'}
                className={`tab-btn ${tab === 'mcp' ? 'active' : ''}`}
                onClick={() => setTab('mcp')}
                data-testid="ext-tab-mcp"
              >
                Connectors ({mcpServers.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'free_apis'}
                className={`tab-btn ${tab === 'free_apis' ? 'active' : ''}`}
                onClick={() => setTab('free_apis')}
                data-testid="ext-tab-free-apis"
              >
                Free APIs ({apiCatalogTotal || 1151})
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
            <button
              type="button"
              className={`pill-btn ${needsRestart ? 'primary' : ''}`}
              data-testid="ext-restart-app-btn"
              onClick={() => void restartDesktopApp()}
              title="Restart Gemini Bots Studio to reload external connectors cleanly"
            >
              <RotateCw size={14} /> Restart App
            </button>
          </div>
        </div>

        {(notice || needsRestart) && (
          <div
            className="panel-card"
            style={{
              fontSize: 12.5,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <span style={{ color: 'var(--ok)' }}>
              {notice || 'Extension configuration updated.'}
            </span>
            {needsRestart && (
              <button type="button" className="pill-btn primary" onClick={() => void restartDesktopApp()}>
                <RotateCw size={13} /> Restart Studio Now
              </button>
            )}
          </div>
        )}

        {tab === 'skills' && (
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <strong>1-Click Codex Starter Skills</strong>
                <button
                  type="button"
                  className="pill-btn primary"
                  data-testid="ext-new-skill-btn"
                  onClick={() => setShowAddSkill(!showAddSkill)}
                >
                  <Plus size={14} /> Create Custom Skill
                </button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                {CODEX_SKILL_STARTERS.map((st) => {
                  const matched = skills.find(
                    (s) => s.name?.toLowerCase() === st.name.toLowerCase() && s.active_winner
                  );
                  return (
                    <div key={st.name} className="preset-card">
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{st.name}</strong>
                          {matched && (
                            <span className="badge ok" data-testid={`starter-skill-installed-${st.name}`}>
                              Installed
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>{st.description}</div>
                      </div>
                      <button
                        type="button"
                        className="pill-btn"
                        disabled={Boolean(matched)}
                        onClick={() => void installStarterSkill(st)}
                      >
                        {matched ? 'Installed' : (
                          <>
                            <Plus size={12} /> Install
                          </>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            {showAddSkill && (
              <form className="panel-card" onSubmit={handleInstallSkill} style={{ display: 'grid', gap: 10 }}>
                <strong>Install Custom SKILL.md</strong>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 180px', gap: 8 }}>
                  <input
                    className="studio-input"
                    placeholder="Skill slug (e.g. api-security-audit)"
                    value={skillName}
                    onChange={(e) => setSkillName(e.target.value)}
                  />
                  <StudioSelect
                    ariaLabel="Skill Scope"
                    value={skillScope}
                    onChange={(v) => setSkillScope(v as 'global' | 'workspace')}
                    options={[
                      { value: 'global', label: 'Global (~/.agents)' },
                      { value: 'workspace', label: 'Workspace (.gemini)' },
                    ]}
                  />
                </div>
                <input
                  className="studio-input"
                  placeholder="Short description of when agents should trigger this skill"
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                />
                <textarea
                  rows={5}
                  className="studio-input"
                  placeholder="# Skill Instructions&#10;Write clear step-by-step commands, checklists, and guardrails..."
                  value={skillInstructions}
                  onChange={(e) => setSkillInstructions(e.target.value)}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="pill-btn" onClick={() => setShowAddSkill(false)}>
                    Cancel
                  </button>
                  <button type="submit" className="pill-btn primary">
                    Install SKILL.md
                  </button>
                </div>
              </form>
            )}

            <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
              <h3 style={{ margin: 0 }}>Installed SKILL.md Catalog ({skills.length})</h3>
              {skills.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>
                  No <code>SKILL.md</code> found yet. Install a starter skill or create a custom one above.
                </div>
              ) : (
                skills.map((s) => (
                  <div
                    key={s.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 0',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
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
                    <button
                      type="button"
                      className="pill-btn"
                      title="Delete skill file"
                      onClick={() => void handleDeleteSkill(s.source_path, s.name)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'mcp' && (
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <strong>{presets.length > 0 ? '1-Click Connector Presets' : 'MCP Connectors'}</strong>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="pill-btn primary"
                    data-testid="mcp-paste-json-btn"
                    onClick={() => {
                      setShowImportMcpJson(!showImportMcpJson);
                      if (!showImportMcpJson) setShowAddMcp(false);
                    }}
                  >
                    <Plus size={14} /> Paste JSON
                  </button>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => {
                      setShowAddMcp(!showAddMcp);
                      if (!showAddMcp) setShowImportMcpJson(false);
                    }}
                  >
                    <Plus size={14} /> Add Custom Connector
                  </button>
                </div>
              </div>
              {presets.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                  {presets.map((p) => {
                    const installedServer = mcpServers.find(
                      (m) =>
                        m.name?.toLowerCase() === p.name.toLowerCase() ||
                        (m.command_or_url === p.command_or_url &&
                          JSON.stringify(m.args || []) === JSON.stringify(p.args || []))
                    );
                    return (
                      <div key={p.id} className="preset-card">
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong>{p.name}</strong>
                            <span className="badge">{p.transport}</span>
                            {installedServer && (
                              <span className="badge ok" data-testid={`preset-installed-${p.id}`}>
                                Installed
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>{p.description}</div>
                        </div>
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={Boolean(installedServer)}
                          onClick={() => void installPresetConnector(p)}
                        >
                          {installedServer ? 'Installed' : (
                            <>
                              <Plus size={12} /> Install
                            </>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {showImportMcpJson && (
              <form className="panel-card" onSubmit={handleImportMcpJson} style={{ display: 'grid', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong>Import MCP Servers from JSON</strong>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Supports <code>{"{\"mcpServers\": {...}}"}</code>, Claude Desktop, Cursor, or single-server JSON
                  </span>
                </div>
                <textarea
                  className="studio-input"
                  data-testid="mcp-json-input"
                  rows={7}
                  style={{ fontFamily: 'monospace', fontSize: 12 }}
                  placeholder={`{\n  "mcpServers": {\n    "Roblox_Studio": {\n      "command": "cmd.exe",\n      "args": ["/c", "cd /d %LOCALAPPDATA%\\\\Roblox && .\\\\mcp.bat"]\n    }\n  }\n}`}
                  value={mcpJsonText}
                  onChange={(e) => {
                    setMcpJsonText(e.target.value);
                    if (mcpJsonError) setMcpJsonError('');
                  }}
                  required
                />
                {mcpJsonError && (
                  <div style={{ color: '#ef4444', fontSize: 12 }}>{mcpJsonError}</div>
                )}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="pill-btn" onClick={() => setShowImportMcpJson(false)}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="pill-btn primary"
                    data-testid="mcp-json-submit"
                    disabled={mcpJsonBusy}
                  >
                    {mcpJsonBusy ? 'Connecting...' : 'Import & Connect'}
                  </button>
                </div>
              </form>
            )}

            {showAddMcp && (
              <form className="panel-card" onSubmit={addMcpServer} style={{ display: 'grid', gap: 10 }}>
                <strong>New MCP Connector (stdio / Streamable HTTP)</strong>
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
                  No MCP connectors installed yet. Click Paste JSON or Install on any preset above.
                </div>
              ) : (
                mcpServers.map((m) => {
                  const statusStr = String(m.last_status || (m.connected ? `Connected (${m.tools_count || 0} tools)` : ''));
                  const hasErr = Boolean(m.last_error) || statusStr.toLowerCase().startsWith('error');
                  return (
                    <div
                      key={m.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 0',
                        borderBottom: '1px solid var(--border)',
                        gap: 10,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{m.name}</strong>
                          <span className="badge">{m.transport}</span>
                          {m.enabled && m.connected && (
                            <span className="badge ok">
                              Connected · {m.tools_count ?? m.tools?.length ?? 0} tools
                            </span>
                          )}
                          {m.enabled && !m.connected && hasErr && (
                            <span className="badge warn" title={statusStr}>
                              {statusStr.slice(0, 64)}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2, wordBreak: 'break-all' }}>
                          <code>
                            {m.command_or_url}
                            {Array.isArray(m.args) && m.args.length > 0 ? ` ${m.args.join(' ')}` : ''}
                          </code>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="pill-btn"
                          title="Reconnect / test MCP server"
                          disabled={!m.enabled || reconnectingMcpId === m.id}
                          onClick={() => void handleReconnectMcp(m.id, m.name)}
                        >
                          <RotateCw size={13} />
                          {reconnectingMcpId === m.id ? 'Testing...' : 'Test'}
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={() => void handleToggleMcp(m.id, !m.enabled)}
                        >
                          <span className={`badge ${m.enabled ? 'ok' : 'warn'}`}>{m.enabled ? 'Enabled' : 'Disabled'}</span>
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          title="Delete connector"
                          onClick={() => void handleDeleteMcp(m.id, m.name)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {tab === 'free_apis' && (
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="panel-card" data-testid="free-api-tester-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <strong>HTTP API Tester</strong>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    Test local or public REST endpoints with custom methods, JSON headers, and request bodies.
                  </div>
                </div>
                <div className="tab-bar" role="group" aria-label="HTTP request method">
                  {FREE_API_TESTER_METHODS.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`tab-btn ${customApiMethod === m ? 'active' : ''}`}
                      data-testid={`free-api-method-${m}`}
                      aria-pressed={customApiMethod === m}
                      onClick={() => setCustomApiMethod(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  className="studio-input"
                  style={{ flex: '1 1 260px', fontFamily: 'var(--font-mono)' }}
                  data-testid="free-api-url-input"
                  aria-label="API Tester URL"
                  value={customApiUrl}
                  onChange={(e) => setCustomApiUrl(e.target.value)}
                  placeholder="https://httpbin.org/anything or http://127.0.0.1:43111/healthz"
                />
                <button
                  type="button"
                  className="pill-btn primary"
                  data-testid="free-api-send-btn"
                  disabled={customApiBusy || !customApiUrl.trim()}
                  onClick={() => void handleSendCustomApi(false)}
                >
                  <Send size={13} /> {customApiBusy ? 'Sending...' : `Send ${customApiMethod}`}
                </button>
              </div>

              <div className="grid-2">
                <div style={{ display: 'grid', gap: 4 }}>
                  <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Headers (JSON)</label>
                  <textarea
                    rows={3}
                    className="studio-input"
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                    data-testid="free-api-headers-input"
                    value={customApiHeaders}
                    onChange={(e) => setCustomApiHeaders(e.target.value)}
                    placeholder='{"Content-Type": "application/json"}'
                  />
                </div>
                <div style={{ display: 'grid', gap: 4 }}>
                  <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Body (JSON or Text{customApiMethod === 'GET' ? ' — skipped for GET' : ''})
                  </label>
                  <textarea
                    rows={3}
                    className="studio-input"
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                    data-testid="free-api-body-input"
                    value={customApiBody}
                    onChange={(e) => setCustomApiBody(e.target.value)}
                    placeholder='{"hello": "world"}'
                  />
                </div>
              </div>

              {customApiError && (
                <div
                  role="alert"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--danger-soft)',
                    color: 'var(--text)',
                    fontSize: 12,
                  }}
                >
                  <span>{customApiError}</span>
                  {customApiNeedsConfirm && (
                    <button
                      type="button"
                      className="pill-btn primary"
                      style={{ minHeight: 24, fontSize: 11 }}
                      data-testid="free-api-confirm-btn"
                      onClick={() => void handleSendCustomApi(true)}
                    >
                      Confirm &amp; Send Remote HTTP
                    </button>
                  )}
                </div>
              )}

              {customApiResult && (
                <div
                  data-testid="free-api-response-card"
                  style={{
                    display: 'grid',
                    gap: 6,
                    padding: 10,
                    borderRadius: 10,
                    background: 'var(--chrome)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className={`badge num-tabular ${customApiResult.ok ? 'ok' : 'danger'}`}>
                        HTTP {customApiResult.status}
                      </span>
                      <span className="badge">{customApiResult.method}</span>
                      <span className="badge num-tabular">{customApiResult.duration_ms} ms</span>
                      <code style={{ fontSize: 11.5 }}>{customApiResult.url}</code>
                    </div>
                    <button type="button" className="pill-btn" style={{ minHeight: 24, fontSize: 11 }} onClick={() => setCustomApiResult(null)}>
                      Clear
                    </button>
                  </div>
                  {customApiResult.headers && Object.keys(customApiResult.headers).length > 0 && (
                    <details style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      <summary style={{ cursor: 'pointer' }}>
                        Response Headers ({Object.keys(customApiResult.headers).length})
                      </summary>
                      <pre className="diff-view" style={{ maxHeight: 110, margin: '4px 0 0' }}>
                        {JSON.stringify(customApiResult.headers, null, 2)}
                      </pre>
                    </details>
                  )}
                  <pre className="diff-view" style={{ maxHeight: 220, margin: 0 }}>
                    {customApiResult.body_json !== null && customApiResult.body_json !== undefined
                      ? JSON.stringify(customApiResult.body_json, null, 2)
                      : customApiResult.body_text || '(empty body)'}
                  </pre>
                </div>
              )}
            </div>

            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <strong>Keyless Public REST APIs ({apiMatchedTotal} / {apiCatalogTotal})</strong>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    Available to all bots via <code>free_api_search</code> and <code>free_api_request</code> with zero API keys.
                  </div>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 220px auto', gap: 8, alignItems: 'center' }}>
                <input
                  className="studio-input"
                  data-testid="free-apis-search-input"
                  placeholder="Search weather, crypto, github, anime, countries, nasa..."
                  value={apiQuery}
                  onChange={(e) => {
                    const nextQ = e.target.value;
                    setApiQuery(nextQ);
                    void loadFreeApis(nextQ, apiCategory);
                  }}
                />
                <StudioSelect
                  ariaLabel="Free API Category"
                  value={apiCategory}
                  onChange={(nextCat) => {
                    setApiCategory(nextCat);
                    void loadFreeApis(apiQuery, nextCat);
                  }}
                  options={[
                    { value: 'All', label: `All Categories (${apiCatalogTotal || 1151})` },
                    ...apiCategories.map((c) => ({ value: c.name, label: `${c.name} (${c.count})` })),
                  ]}
                />
                <button type="button" className="pill-btn" onClick={() => void loadFreeApis(apiQuery, apiCategory)}>
                  <Search size={13} /> Search
                </button>
              </div>
            </div>

            {apiTestResult && (
              <div className="panel-card" style={{ display: 'grid', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong>
                    HTTP {apiTestResult.status} &middot; {apiTestResult.ok ? 'OK' : 'Error'} &middot; {apiTestResult.url}
                  </strong>
                  <button type="button" className="pill-btn" onClick={() => setApiTestResult(null)}>
                    Close
                  </button>
                </div>
                <pre className="diff-view" style={{ maxHeight: 220, overflow: 'auto' }}>
                  {apiTestResult.raw_preview}
                </pre>
              </div>
            )}

            <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
              {freeApis.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>No matching free public APIs found.</div>
              ) : (
                freeApis.map((entry, idx) => (
                  <div
                    key={`${entry.id}:${entry.url}:${idx}`}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 0',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong>{entry.name}</strong>
                        <span className="badge">{entry.category}</span>
                        <span className="badge">CORS: {entry.cors}</span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{entry.description}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        <code>{entry.url}</code>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="pill-btn"
                        data-testid={`free-api-try-${idx}`}
                        onClick={() => {
                          setCustomApiUrl(entry.url);
                          setCustomApiMethod('GET');
                        }}
                      >
                        Load in Tester
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        disabled={testingUrl === entry.url}
                        onClick={() => void handleTestApi(entry)}
                      >
                        <Globe size={12} /> {testingUrl === entry.url ? 'Testing...' : 'Test GET'}
                      </button>
                      <a
                        href={entry.url}
                        target="_blank"
                        rel="noreferrer"
                        className="pill-btn"
                        title="Open endpoint URL"
                      >
                        <ExternalLink size={12} />
                      </a>
                    </div>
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
                <div
                  key={p.manifest.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '6px 0',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div>
                    <strong>{p.manifest.id}</strong> <span className="badge">v{p.manifest.version}</span>
                  </div>
                  <span className={`badge ${p.enabled ? 'ok' : 'warn'}`}>
                    {p.enabled ? 'Installed · Enabled' : 'Installed · Disabled'}
                  </span>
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

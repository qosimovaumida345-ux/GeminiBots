import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Cloud,
  ExternalLink,
  GitBranch,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Pause,
  Play,
  Plus,
  Puzzle,
  RotateCw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  ConnectorPreset,
  ConnectorProviderId,
  FreeApiCallResult,
  FreePublicApiEntry,
  GitHubDeviceFlowStartResponse,
  HttpRequestInput,
  HttpRequestResult,
  RuntimeApiClient,
  ServiceConnectorRecord,
  openExternalUrl,
  restartDesktopApp,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { ConnectorLogo } from './ConnectorLogo';
import { useI18n } from '../lib/i18n';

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
  const { t } = useI18n();
  const defaultApiBaseUrl = ((client as { baseUrl?: string } | undefined)?.baseUrl || 'http://127.0.0.1:43111').replace(/\/+$/, '');
  const [tab, setTab] = useState<'skills' | 'mcp' | 'free_apis' | 'plugins'>(initialTab);
  const [skills, setSkills] = useState<any[]>([]);
  const [mcpServers, setMcpServers] = useState<any[]>([]);
  const [presets, setPresets] = useState<ConnectorPreset[]>([]);
  const [plugins, setPlugins] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [mutationBusy, setMutationBusy] = useState(false);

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
  const [mcpSecretId, setMcpSecretId] = useState('');

  const [apiQuery, setApiQuery] = useState('');
  const [apiCategory, setApiCategory] = useState('All');
  const [apiCatalogTotal, setApiCatalogTotal] = useState(0);
  const [apiMatchedTotal, setApiMatchedTotal] = useState(0);
  const [apiCategories, setApiCategories] = useState<{ name: string; count: number }[]>([]);
  const [freeApis, setFreeApis] = useState<FreePublicApiEntry[]>([]);
  const [testingUrl, setTestingUrl] = useState<string | null>(null);
  const [apiTestResult, setApiTestResult] = useState<FreeApiCallResult | null>(null);

  const [customApiMethod, setCustomApiMethod] = useState<FreeApiTesterMethod>('GET');
  const [customApiUrl, setCustomApiUrl] = useState(`${defaultApiBaseUrl}/healthz`);
  const [customApiHeaders, setCustomApiHeaders] = useState('{}');
  const [customApiBody, setCustomApiBody] = useState('');
  const [customApiBusy, setCustomApiBusy] = useState(false);
  const [customApiError, setCustomApiError] = useState('');
  const [customApiNeedsConfirm, setCustomApiNeedsConfirm] = useState(false);
  const [customApiResult, setCustomApiResult] = useState<HttpRequestResult | null>(null);

  const [notice, setNotice] = useState('');
  const [needsRestart, setNeedsRestart] = useState(false);

  // R6 External Service Connectors (GitHub, Render, Vercel, Supabase, Neon, Cloudflare, Linear, Slack, Discord)
  const [serviceConnectors, setServiceConnectors] = useState<ServiceConnectorRecord[]>([]);
  const [svcBusy, setSvcBusy] = useState<string | null>(null);
  const [ghAuthTab, setGhAuthTab] = useState<'device' | 'pat'>('device');
  const [ghClientId, setGhClientId] = useState('');
  const [ghDeviceFlow, setGhDeviceFlow] = useState<GitHubDeviceFlowStartResponse | null>(null);
  const [ghPatInput, setGhPatInput] = useState('');
  const [tokenInputs, setTokenInputs] = useState<Record<string, string>>({});
  const [extraFieldInputs, setExtraFieldInputs] = useState<Record<string, string>>({});

  const loadAll = async () => {
    setLoading(true);
    setLoadError('');
    const q = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = Promise.allSettled([
        client.req<{ skills: any[] }>(`/api/skills${q}`),
        client.req<{ servers: any[] }>('/api/mcp/servers'),
        client.req<{ plugins: any[] }>('/api/plugins'),
        client.getConnectorPresets(),
        client.listConnectors(),
      ]);
      const timedOut = new Promise<null>((resolve) => {
        timeoutId = setTimeout(() => resolve(null), 10_000);
      });
      const results = await Promise.race([work, timedOut]);
      if (!results) {
        setLoadError(t('ext.loadError'));
        return;
      }
      const [s, m, p, c, svc] = results;
      const errs: string[] = [];
      if (s.status === 'fulfilled') setSkills(s.value?.skills || []);
      else errs.push(String(s.reason?.message || 'skills').trim());
      if (m.status === 'fulfilled') setMcpServers(m.value?.servers || []);
      else errs.push(String(m.reason?.message || 'mcp').trim());
      if (p.status === 'fulfilled') setPlugins(p.value?.plugins || []);
      if (c.status === 'fulfilled') setPresets(c.value?.presets || []);
      if (svc.status === 'fulfilled') setServiceConnectors(svc.value?.connectors || []);
      const uniqueErrs = Array.from(new Set(errs.filter(Boolean)));
      if (s.status === 'rejected' && m.status === 'rejected') {
        setLoadError(uniqueErrs.join('; ') || t('ext.loadError'));
      } else if (uniqueErrs.length > 0 && s.status === 'rejected') {
        setLoadError(uniqueErrs.join('; ') || t('ext.loadError'));
      }
    } catch (err: any) {
      setLoadError(err?.message || t('ext.loadError'));
      setLoading(false);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      setLoading(false);
    }
  };

  const handleGitHubDeviceStart = async () => {
    if (!ghClientId.trim()) return;
    setSvcBusy('github');
    try {
      const res = await client.startGitHubDeviceFlow({ client_id: ghClientId.trim() });
      setGhDeviceFlow(res);
      setNotice(`Enter code ${res.user_code} on GitHub, then click Check Status.`);
      await openExternalUrl(res.verification_uri);
    } catch (err: any) {
      setNotice(`GitHub Device Flow error: ${err?.message || 'Failed to start'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const handleGitHubDevicePoll = async () => {
    if (!ghClientId.trim() || !ghDeviceFlow?.device_code) return;
    setSvcBusy('github');
    try {
      const res = await client.pollGitHubDeviceFlow({
        client_id: ghClientId.trim(),
        device_code: ghDeviceFlow.device_code,
      });
      if (res.status === 'connected') {
        setGhDeviceFlow(null);
        setNotice(`GitHub connected: ${res.connector?.account_label || 'authenticated'}`);
        await loadAll();
      } else {
        setNotice(`GitHub status: ${res.status}${res.error ? ` — ${res.error}` : ' (finish login on GitHub)'}`);
      }
    } catch (err: any) {
      setNotice(`GitHub poll error: ${err?.message || 'Failed'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const handleConnectGitHubPat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ghPatInput.trim()) return;
    setSvcBusy('github');
    try {
      const res = await client.connectGitHubPat(ghPatInput.trim());
      setGhPatInput('');
      setNotice(`GitHub connected (${res.connector.account_label || res.connector.masked_preview})`);
      await loadAll();
    } catch (err: any) {
      setNotice(`GitHub PAT error: ${err?.message || 'Failed'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const handleConnectTokenService = async (provider: ConnectorProviderId) => {
    const tok = (tokenInputs[provider] || '').trim();
    const extra = (extraFieldInputs[provider] || '').trim();
    if (!tok && !extra) return;
    setSvcBusy(provider);
    try {
      const payload: {
        token: string;
        team_id?: string;
        account_id?: string;
        webhook_url?: string;
        channel_id?: string;
      } = { token: tok };
      if (provider === 'vercel' && extra) payload.team_id = extra;
      if (provider === 'cloudflare' && extra) payload.account_id = extra;
      if (provider === 'slack' || provider === 'discord') {
        if (tok.startsWith('https://') || tok.startsWith('http://')) {
          payload.webhook_url = tok;
          payload.token = '';
        }
        if (extra) payload.channel_id = extra;
      }
      const res = await client.connectServiceConnector(provider, payload);
      setTokenInputs((prev) => ({ ...prev, [provider]: '' }));
      setNotice(`${provider} connected: ${res.connector.account_label || res.connector.masked_preview}`);
      await loadAll();
    } catch (err: any) {
      setNotice(`${provider} error: ${err?.message || 'Connection failed'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const handleTestServiceConnector = async (provider: ConnectorProviderId) => {
    setSvcBusy(provider);
    try {
      const res = await client.testServiceConnector(provider);
      setNotice(`${provider}: ${res.connector.status} (${res.connector.account_label || res.connector.masked_preview})`);
      await loadAll();
    } catch (err: any) {
      setNotice(`${provider} test failed: ${err?.message || 'Error'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const handleDisconnectServiceConnector = async (provider: ConnectorProviderId) => {
    setSvcBusy(provider);
    try {
      await client.disconnectServiceConnector(provider);
      setNotice(`Disconnected ${provider}.`);
      await loadAll();
    } catch (err: any) {
      setNotice(`${provider} disconnect failed: ${err?.message || 'Error'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const loadFreeApis = async (q = apiQuery, cat = apiCategory) => {
    try {
      const res = await client.searchFreeApis(q, cat, 40);
      setApiCatalogTotal(res.total_catalog);
      setApiMatchedTotal(res.matched_total);
      setApiCategories(res.categories || []);
      setFreeApis(res.apis || []);
    } catch {
      // Non-fatal optional catalog fetch
    }
  };

  useEffect(() => {
    void loadAll();
    void loadFreeApis('', 'All');
  }, [client, workspaceRoot]);

  const handleInstallSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!skillName.trim()) return;
    setMutationBusy(true);
    setLoadError('');
    try {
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
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to install skill');
    } finally {
      setMutationBusy(false);
    }
  };

  const installStarterSkill = async (starter: (typeof CODEX_SKILL_STARTERS)[number]) => {
    setMutationBusy(true);
    setLoadError('');
    try {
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
    } catch (err: any) {
      setLoadError(err?.message || `Failed to install ${starter.name}`);
    } finally {
      setMutationBusy(false);
    }
  };

  const handleDeleteSkill = async (sourcePath: string, name: string) => {
    setMutationBusy(true);
    setLoadError('');
    try {
      await client.deleteSkill(sourcePath);
      setNotice(`Removed skill: ${name}`);
      await loadAll();
    } catch (err: any) {
      setLoadError(err?.message || `Failed to remove skill ${name}`);
    } finally {
      setMutationBusy(false);
    }
  };

  const addMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpCmdUrl.trim()) return;
    const boundSecret = mcpSecretId.trim();
    setMutationBusy(true);
    setLoadError('');
    try {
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
          ...(boundSecret ? { secret_id: boundSecret, auto_link_connector: true } : {}),
        }),
      });
      const statusLabel = res.last_status || (res.connected ? `Connected (${res.tools_count ?? 0} tools)` : 'Saved');
      setNotice(`MCP connector ${mcpName.trim()}: ${statusLabel}`);
      setMcpName('');
      setMcpCmdUrl('');
      setMcpArgs('');
      setMcpSecretId('');
      setShowAddMcp(false);
      await loadAll();
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to add MCP server');
    } finally {
      setMutationBusy(false);
    }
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

  const installPresetConnector = async (preset: ConnectorPreset, overrideSecretId?: string) => {
    const secretId = overrideSecretId || preset.suggested_secret_id || undefined;
    try {
      await client.installMcpPreset(preset.id, {
        ...(secretId ? { secret_id: secretId, auto_link_connector: true } : {}),
      });
      setNotice(
        secretId
          ? `Installed & linked MCP connector: ${preset.name} (${secretId})`
          : `Installed connector: ${preset.name}`,
      );
    } catch {
      await client.req('/api/mcp/servers', {
        method: 'POST',
        body: JSON.stringify({
          name: preset.name,
          transport: preset.transport,
          command_or_url: preset.command_or_url,
          args: preset.args,
          ...(secretId ? { secret_id: secretId, auto_link_connector: true } : {}),
        }),
      });
      setNotice(`Installed connector: ${preset.name}`);
    }
    await loadAll();
  };

  const handleAutoLinkConnectorMcp = async (providerId: string, preset: ConnectorPreset) => {
    setSvcBusy(providerId);
    try {
      const secretId = preset.suggested_secret_id || `conn_${providerId}`;
      await client.installMcpPreset(preset.id, {
        secret_id: secretId,
        auto_link_connector: true,
      });
      setNotice(`Linked ${providerId} connector to MCP preset ${preset.name} (${secretId}).`);
      await loadAll();
    } catch (err: any) {
      setNotice(`MCP link error for ${providerId}: ${err?.message || 'Failed'}`);
    } finally {
      setSvcBusy(null);
    }
  };

  const handleToggleMcp = async (id: string, nextEnabled: boolean) => {
    setMutationBusy(true);
    setLoadError('');
    try {
      await client.toggleMcpServer(id, nextEnabled);
      await loadAll();
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to update MCP server');
    } finally {
      setMutationBusy(false);
    }
  };

  const handleDeleteMcp = async (id: string, name: string) => {
    setMutationBusy(true);
    setLoadError('');
    try {
      await client.deleteMcpServer(id);
      setNotice(`Removed connector: ${name}`);
      await loadAll();
    } catch (err: any) {
      setLoadError(err?.message || `Failed to remove connector ${name}`);
    } finally {
      setMutationBusy(false);
    }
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
            <h2 style={{ margin: 0 }}>{t('ext.title')}</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              {t('ext.subtitle')} ({apiCatalogTotal || 1151} APIs)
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
                {t('ext.skillsTab')} ({skills.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'mcp'}
                className={`tab-btn ${tab === 'mcp' ? 'active' : ''}`}
                onClick={() => setTab('mcp')}
                data-testid="ext-tab-mcp"
              >
                {t('ext.connectorsTab')} ({mcpServers.length})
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
            <button type="button" className="pill-btn" disabled={loading || mutationBusy} onClick={() => void loadAll()}>
              {loading ? <Loader2 size={14} className="studio-spin" /> : <Puzzle size={14} />} {t('common.refresh')}
            </button>
            <button
              type="button"
              className={`pill-btn ${needsRestart ? 'primary' : ''}`}
              data-testid="ext-restart-app-btn"
              onClick={() => void restartDesktopApp()}
              title="Restart Gemini Bots Studio to reload external connectors cleanly"
            >
              <RotateCw size={14} /> {t('settings.restartNow')}
            </button>
          </div>
        </div>

        {loading && skills.length === 0 && mcpServers.length === 0 && (
          <div className="panel-card" data-testid="ext-loading-state" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <Loader2 size={15} className="studio-spin" />
            <span>{t('common.loading')}</span>
          </div>
        )}

        {loadError && (
          <div
            className="panel-card"
            role="alert"
            data-testid="ext-error-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              borderColor: 'rgba(248, 113, 113, 0.4)',
              background: 'var(--danger-soft)',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--danger)', fontSize: 12.5 }}>
              <AlertTriangle size={14} /> {loadError}
            </span>
            <button
              type="button"
              className="pill-btn"
              data-testid="ext-retry-btn"
              disabled={loading}
              onClick={() => void loadAll()}
            >
              <RotateCw size={12} /> {t('common.retry')}
            </button>
          </div>
        )}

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
            {/* R6: External Service Connectors (GitHub, Render, Vercel + Companion Services) */}
            <div className="panel-card" data-testid="service-connectors-card" style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Cloud size={15} color="var(--accent-blue)" />
                  <strong>Cloud &amp; Developer Service Connectors</strong>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Encrypted in Windows DPAPI · GitHub push stays approval-gated
                </span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10 }}>
                {/* GitHub Card */}
                {(() => {
                  const gh = serviceConnectors.find((c) => c.provider === 'github');
                  const connected = gh?.status === 'connected';
                  const matchingPreset = presets.find(
                    (p) =>
                      p.id === gh?.linked_mcp_preset ||
                      p.provider_id === 'github' ||
                      p.id === 'github',
                  );
                  const linkedServer = matchingPreset
                    ? mcpServers.find(
                        (m) =>
                          m.name?.toLowerCase() === matchingPreset.name.toLowerCase() ||
                          m.id === matchingPreset.id ||
                          m.secret_id === 'conn_github',
                      )
                    : undefined;
                  return (
                    <div
                      data-testid="service-connector-github"
                      style={{
                        display: 'grid',
                        gap: 8,
                        padding: 10,
                        borderRadius: 10,
                        background: 'var(--chrome)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <ConnectorLogo id="github" name="GitHub" size={22} />
                          <strong>GitHub</strong>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                          {(gh?.linked_mcp_preset || linkedServer) && (
                            <span className="badge blue" data-testid="connector-mcp-linked-github">
                              <Link2 size={10} /> MCP: {gh?.linked_mcp_preset || matchingPreset?.id}
                            </span>
                          )}
                          <span className={`badge ${connected ? 'ok' : ''}`}>
                            {connected ? gh?.account_label || 'Connected' : 'Not Connected'}
                          </span>
                        </div>
                      </div>

                      {connected && gh ? (
                        <div style={{ display: 'grid', gap: 6 }}>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            {gh.auth_mode} · <code>{gh.masked_preview}</code>
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={svcBusy === 'github'}
                              onClick={() => void handleTestServiceConnector('github')}
                            >
                              Test
                            </button>
                            {matchingPreset && !linkedServer && (
                              <button
                                type="button"
                                className="pill-btn primary"
                                disabled={svcBusy === 'github'}
                                data-testid="connector-install-mcp-github"
                                onClick={() => void handleAutoLinkConnectorMcp('github', matchingPreset)}
                              >
                                <Link2 size={11} /> Install Matching MCP
                              </button>
                            )}
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={svcBusy === 'github'}
                              onClick={() => void handleDisconnectServiceConnector('github')}
                            >
                              Disconnect
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="tab-bar" role="group" aria-label="GitHub Auth Mode">
                            <button
                              type="button"
                              className={`tab-btn ${ghAuthTab === 'device' ? 'active' : ''}`}
                              onClick={() => setGhAuthTab('device')}
                            >
                              Device Flow
                            </button>
                            <button
                              type="button"
                              className={`tab-btn ${ghAuthTab === 'pat' ? 'active' : ''}`}
                              onClick={() => setGhAuthTab('pat')}
                            >
                              PAT Token
                            </button>
                          </div>
                          {ghAuthTab === 'device' ? (
                            <div style={{ display: 'grid', gap: 6 }}>
                              <input
                                className="studio-input compact"
                                placeholder="GitHub OAuth Client ID"
                                value={ghClientId}
                                onChange={(e) => setGhClientId(e.target.value)}
                              />
                              {ghDeviceFlow ? (
                                <div style={{ display: 'grid', gap: 6, fontSize: 12 }}>
                                  <div>
                                    Code: <strong className="badge blue">{ghDeviceFlow.user_code}</strong>
                                  </div>
                                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                    <button
                                      type="button"
                                      className="pill-btn"
                                      onClick={() => void openExternalUrl(ghDeviceFlow.verification_uri)}
                                    >
                                      <ExternalLink size={12} /> Open GitHub
                                    </button>
                                    <button
                                      type="button"
                                      className="pill-btn primary"
                                      disabled={svcBusy === 'github'}
                                      onClick={() => void handleGitHubDevicePoll()}
                                    >
                                      Check Status
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="pill-btn primary"
                                  disabled={!ghClientId.trim() || svcBusy === 'github'}
                                  onClick={() => void handleGitHubDeviceStart()}
                                >
                                  Start Device Login
                                </button>
                              )}
                            </div>
                          ) : (
                            <form onSubmit={handleConnectGitHubPat} style={{ display: 'flex', gap: 6 }}>
                              <input
                                type="password"
                                className="studio-input compact"
                                placeholder="ghp_..."
                                value={ghPatInput}
                                onChange={(e) => setGhPatInput(e.target.value)}
                              />
                              <button
                                type="submit"
                                className="pill-btn primary"
                                disabled={!ghPatInput.trim() || svcBusy === 'github'}
                              >
                                Connect
                              </button>
                            </form>
                          )}
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* Render, Vercel + Companion Cards */}
                {(
                  [
                    { id: 'render', title: 'Render', placeholder: 'rnd_ API key' },
                    { id: 'vercel', title: 'Vercel', placeholder: 'Vercel token', extraPlaceholder: 'Team ID (optional)' },
                    { id: 'supabase', title: 'Supabase', placeholder: 'sbp_ access token' },
                    { id: 'neon', title: 'Neon', placeholder: 'napi_ API key' },
                    { id: 'cloudflare', title: 'Cloudflare', placeholder: 'API Token', extraPlaceholder: 'Account ID (optional)' },
                    { id: 'linear', title: 'Linear', placeholder: 'lin_api_ key' },
                    { id: 'slack', title: 'Slack', placeholder: 'Webhook URL or xoxb- token', extraPlaceholder: 'Channel ID (if bot)' },
                    { id: 'discord', title: 'Discord', placeholder: 'Webhook URL or bot token', extraPlaceholder: 'Channel ID (if bot)' },
                  ] as const
                ).map((meta) => {
                  const rec = serviceConnectors.find((c) => c.provider === meta.id);
                  const connected = rec?.status === 'connected';
                  const matchingPreset = presets.find(
                    (p) =>
                      p.id === rec?.linked_mcp_preset ||
                      p.provider_id === meta.id ||
                      p.id === meta.id,
                  );
                  const linkedServer = matchingPreset
                    ? mcpServers.find(
                        (m) =>
                          m.name?.toLowerCase() === matchingPreset.name.toLowerCase() ||
                          m.id === matchingPreset.id ||
                          m.secret_id === `conn_${meta.id}`,
                      )
                    : undefined;
                  return (
                    <div
                      key={meta.id}
                      data-testid={`service-connector-${meta.id}`}
                      style={{
                        display: 'grid',
                        gap: 8,
                        padding: 10,
                        borderRadius: 10,
                        background: 'var(--chrome)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <ConnectorLogo id={meta.id} name={meta.title} size={22} />
                          <strong>{meta.title}</strong>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                          {(rec?.linked_mcp_preset || linkedServer) && (
                            <span className="badge blue" data-testid={`connector-mcp-linked-${meta.id}`}>
                              <Link2 size={10} /> MCP: {rec?.linked_mcp_preset || matchingPreset?.id}
                            </span>
                          )}
                          <span className={`badge ${connected ? 'ok' : ''}`}>
                            {connected ? rec?.account_label || 'Connected' : 'Not Connected'}
                          </span>
                        </div>
                      </div>
                      {connected && rec ? (
                        <div style={{ display: 'grid', gap: 6 }}>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            <code>{rec.masked_preview}</code>
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={svcBusy === meta.id}
                              onClick={() => void handleTestServiceConnector(meta.id)}
                            >
                              Test
                            </button>
                            {matchingPreset && !linkedServer && (
                              <button
                                type="button"
                                className="pill-btn primary"
                                disabled={svcBusy === meta.id}
                                data-testid={`connector-install-mcp-${meta.id}`}
                                onClick={() => void handleAutoLinkConnectorMcp(meta.id, matchingPreset)}
                              >
                                <Link2 size={11} /> Install Matching MCP
                              </button>
                            )}
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={svcBusy === meta.id}
                              onClick={() => void handleDisconnectServiceConnector(meta.id)}
                            >
                              Disconnect
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div style={{ display: 'grid', gap: 6 }}>
                          <input
                            type="password"
                            className="studio-input compact"
                            placeholder={meta.placeholder}
                            value={tokenInputs[meta.id] || ''}
                            onChange={(e) =>
                              setTokenInputs((prev) => ({ ...prev, [meta.id]: e.target.value }))
                            }
                          />
                          {'extraPlaceholder' in meta && meta.extraPlaceholder && (
                            <input
                              type="text"
                              className="studio-input compact"
                              placeholder={meta.extraPlaceholder}
                              value={extraFieldInputs[meta.id] || ''}
                              onChange={(e) =>
                                setExtraFieldInputs((prev) => ({ ...prev, [meta.id]: e.target.value }))
                              }
                            />
                          )}
                          <button
                            type="button"
                            className="pill-btn primary"
                            disabled={svcBusy === meta.id || !(tokenInputs[meta.id] || '').trim()}
                            onClick={() => void handleConnectTokenService(meta.id)}
                          >
                            <KeyRound size={12} /> Connect {meta.title}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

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
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <ConnectorLogo id={p.id} name={p.name} url={p.command_or_url} size={20} />
                            <strong>{p.name}</strong>
                            <span className="badge">{p.transport}</span>
                            {p.connected && p.suggested_secret_id && (
                              <span className="badge blue" data-testid={`preset-secret-hint-${p.id}`}>
                                <Link2 size={10} /> {p.suggested_secret_id}
                              </span>
                            )}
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

            {showAddMcp && (() => {
              const suggestionMap = new Map<string, { label: string; secretId: string }>();
              for (const p of presets) {
                if (p.connected && p.suggested_secret_id) {
                  suggestionMap.set(p.suggested_secret_id, {
                    label: p.provider_id || p.name,
                    secretId: p.suggested_secret_id,
                  });
                }
              }
              for (const c of serviceConnectors) {
                if (c.status === 'connected' && c.provider) {
                  const sid = `conn_${c.provider}`;
                  if (!suggestionMap.has(sid)) {
                    suggestionMap.set(sid, { label: String(c.provider), secretId: sid });
                  }
                }
              }
              const secretSuggestions = Array.from(suggestionMap.values());
              return (
              <form className="panel-card" onSubmit={addMcpServer} data-testid="add-mcp-form" style={{ display: 'grid', gap: 10 }}>
                <strong>New MCP Connector (stdio / Streamable HTTP)</strong>
                {secretSuggestions.length > 0 && (
                  <div style={{ display: 'grid', gap: 6 }} data-testid="mcp-secret-suggestions">
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Bind credential from connected services:
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {secretSuggestions.map((s) => {
                        const isSelected = mcpSecretId === s.secretId;
                        return (
                          <button
                            key={s.secretId}
                            type="button"
                            className={`pill-btn ${isSelected ? 'primary' : ''}`}
                            style={{ minHeight: 26, fontSize: 11.5 }}
                            data-testid={`mcp-secret-suggestion-${s.secretId}`}
                            onClick={() => setMcpSecretId(isSelected ? '' : s.secretId)}
                          >
                            <Link2 size={11} /> Use {s.label} token ({s.secretId})
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    className="studio-input compact"
                    style={{ maxWidth: 280, fontFamily: 'var(--font-mono)', fontSize: 12 }}
                    placeholder="Bound Secret ID (optional, e.g. conn_github)"
                    value={mcpSecretId}
                    onChange={(e) => setMcpSecretId(e.target.value)}
                  />
                  {mcpSecretId.trim() && (
                    <span className="badge blue" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Link2 size={11} /> Auto-linked: {mcpSecretId.trim()}
                      <button
                        type="button"
                        aria-label="Clear bound secret"
                        onClick={() => setMcpSecretId('')}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          color: 'inherit',
                          cursor: 'pointer',
                          padding: 0,
                          display: 'inline-flex',
                        }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  )}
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
              );
            })()}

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
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <ConnectorLogo id={m.id} name={m.name} url={m.command_or_url} size={20} />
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
                  placeholder={`https://httpbin.org/anything or ${defaultApiBaseUrl}/healthz`}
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
  const { t } = useI18n();
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState('Morning Check');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [tz, setTz] = useState('UTC');
  const [prompt, setPrompt] = useState('Run project test suite and summarize any failures');
  const [misfire, setMisfire] = useState('skip');

  const reload = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const r = await client.req<{ schedules: any[] }>('/api/schedules');
      setItems(r.schedules || []);
    } catch (err: any) {
      setLoadError(err?.message || t('sched.loadError'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reload();
  }, [client]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setLoadError('');
    try {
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
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to create schedule');
    } finally {
      setBusy(false);
    }
  };

  const togglePause = async (id: string) => {
    setBusy(true);
    setLoadError('');
    try {
      await client.req(`/api/schedules/${id}/pause`, { method: 'POST' });
      await reload();
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to toggle schedule');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0 }}>{t('sched.title')}</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>{t('sched.subtitle')}</p>
          </div>
          <button type="button" className="pill-btn" disabled={loading || busy} onClick={() => void reload()}>
            {loading ? <Loader2 size={14} className="studio-spin" /> : <RotateCw size={14} />} {t('common.refresh')}
          </button>
        </div>
        {loadError && (
          <div
            className="panel-card"
            role="alert"
            data-testid="sched-error-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              borderColor: 'rgba(248, 113, 113, 0.4)',
              background: 'var(--danger-soft)',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--danger)', fontSize: 12.5 }}>
              <AlertTriangle size={14} /> {loadError}
            </span>
            <button type="button" className="pill-btn" data-testid="sched-retry-btn" disabled={loading} onClick={() => void reload()}>
              <RotateCw size={12} /> {t('common.retry')}
            </button>
          </div>
        )}
        <form className="panel-card" onSubmit={create} style={{ display: 'grid', gap: 10 }}>
          <strong>{t('sched.createSchedule')}</strong>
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
            <button type="submit" className="pill-btn primary" disabled={busy}>
              {busy ? <Loader2 size={14} className="studio-spin" /> : <CalendarClock size={14} />} {t('sched.createSchedule')}
            </button>
          </div>
        </form>

        {loading && items.length === 0 ? (
          <div className="panel-card" data-testid="sched-loading-state" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <Loader2 size={15} className="studio-spin" />
            <span>{t('common.loading')}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="panel-card" style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {t('sched.noSchedules')}
          </div>
        ) : null}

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
            <button type="button" className="pill-btn" disabled={busy} onClick={() => void togglePause(s.id)}>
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

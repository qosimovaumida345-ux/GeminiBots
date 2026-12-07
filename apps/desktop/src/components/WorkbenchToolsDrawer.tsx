import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Database,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  FileSpreadsheet,
  GitBranch,
  KeyRound,
  Network,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Table2,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type {
  BatchDocumentResultItem,
  CiDiagnosisReport,
  CiRunsResponse,
  DbQueryResult,
  DbRowsResponse,
  DbTableInfo,
  DbTargetRef,
  DiscoveredDbCandidate,
  DiscoveredHttpEndpoint,
  DocumentExtractResult,
  GitHubWorkspaceStatus,
  HttpHistoryItem,
  HttpRequestResult,
  LeakScanReport,
  ListeningPortInfo,
  PortProbeResult,
  RuntimeApiClient,
  SavedDbConnection,
  ServiceConnectorRecord,
  VaultEnvOverview,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { ConnectorLogo } from './ConnectorLogo';
import { useI18n } from '../lib/i18n';

export type WorkbenchTabId = 'ports' | 'ci' | 'api' | 'db' | 'vault' | 'rules_docs' | 'terminal';

export interface WorkbenchToolsDrawerProps {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  open: boolean;
  embedded?: boolean;
  initialTab?: WorkbenchTabId;
  activeTab?: WorkbenchTabId;
  onTabChange?: (tab: WorkbenchTabId) => void;
  onClose: () => void;
  onSendPrompt: (prompt: string) => void;
  onWorkspaceMutated?: () => void;
}

const SENSITIVE_COL_REGEX =
  /(?:password|passwd|secret|token|api_?key|private_?key|auth|salt|hash|cvv|card_?num|ssn)/i;

export function isSensitiveColumnName(colName: string): boolean {
  return SENSITIVE_COL_REGEX.test(colName || '');
}

export function maskSensitiveCellValue(colName: string, val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  const str = typeof val === 'string' ? val : JSON.stringify(val);
  if (isSensitiveColumnName(colName)) {
    return str.length <= 4 ? '****' : `${str.slice(0, 2)}••••${str.slice(-2)}`;
  }
  if (
    /\b(?:sk_live_|sk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{12,}|whsec_|nvapi-|gh[pousr]_|Bearer\s+[A-Za-z0-9._-]{10,})/i.test(
      str,
    )
  ) {
    return '***REDACTED***';
  }
  return str;
}

export function isSqlPotentiallyMutating(sql: string): boolean {
  const stripped = sql
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, ' ')
    .trim()
    .replace(/;+$/, '')
    .trim();
  if (!stripped || stripped.includes(';')) return true;
  const upper = stripped.toUpperCase();
  const firstWord = upper.split(/\s+/)[0] || '';
  if (firstWord === 'SELECT' || firstWord === 'SHOW') return false;
  if (firstWord === 'PRAGMA') {
    return upper.includes('=') || upper.includes('WRITABLE_SCHEMA');
  }
  if (firstWord === 'EXPLAIN') {
    return /\b(ANALYZE|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|GRANT|REVOKE|CALL|DO|COPY)\b/.test(
      upper,
    );
  }
  if (firstWord === 'WITH') {
    return /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|CALL|DO)\b/.test(
      upper,
    );
  }
  return true;
}

const HTTP_METHOD_OPTIONS = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'PATCH', label: 'PATCH' },
  { value: 'DELETE', label: 'DELETE' },
  { value: 'HEAD', label: 'HEAD' },
  { value: 'OPTIONS', label: 'OPTIONS' },
];

const DB_KIND_OPTIONS = [
  { value: 'auto', label: 'Auto Detect' },
  { value: 'sqlite', label: 'SQLite' },
  { value: 'postgres', label: 'PostgreSQL' },
];

const ENV_FILE_OPTIONS = [
  { value: '.env', label: '.env' },
  { value: '.env.local', label: '.env.local' },
  { value: '.env.development', label: '.env.development' },
];

const WORKBENCH_TABS: { id: WorkbenchTabId; label: string; Icon: React.FC<{ size?: number }> }[] = [
  { id: 'ports', label: 'Ports', Icon: Network },
  { id: 'ci', label: 'CI', Icon: GitBranch },
  { id: 'api', label: 'API Tester', Icon: Send },
  { id: 'db', label: 'DB', Icon: Database },
  { id: 'vault', label: '.env Vault', Icon: KeyRound },
  { id: 'rules_docs', label: 'Rules & Docs', Icon: BookOpen },
  { id: 'terminal', label: 'Terminal', Icon: Terminal },
];

export const WorkbenchToolsDrawer: React.FC<WorkbenchToolsDrawerProps> = ({
  client,
  workspaceRoot,
  open,
  embedded = false,
  initialTab = 'ports',
  activeTab: controlledTab,
  onTabChange,
  onClose,
  onSendPrompt,
  onWorkspaceMutated,
}) => {
  const { t } = useI18n();
  const [internalTab, setInternalTab] = useState<WorkbenchTabId>(initialTab);
  const activeTab = controlledTab ?? internalTab;

  const selectTab = (tabId: WorkbenchTabId) => {
    setInternalTab(tabId);
    onTabChange?.(tabId);
  };

  // --- Ports State ---
  const [ports, setPorts] = useState<ListeningPortInfo[]>([]);
  const [portsLoading, setPortsLoading] = useState(false);
  const [portsErr, setPortsErr] = useState('');
  const [probePortInput, setProbePortInput] = useState('3000');
  const [probeHostInput, setProbeHostInput] = useState('127.0.0.1');
  const [probeResult, setProbeResult] = useState<PortProbeResult | null>(null);
  const [portActionStatus, setPortActionStatus] = useState('');

  // --- CI & Service Deploy State ---
  const [ciRunsData, setCiRunsData] = useState<CiRunsResponse | null>(null);
  const [ciLoading, setCiLoading] = useState(false);
  const [ciErr, setCiErr] = useState('');
  const [ciDiag, setCiDiag] = useState<CiDiagnosisReport | null>(null);
  const [ciDiagLoading, setCiDiagLoading] = useState<number | null>(null);
  const [ghStatus, setGhStatus] = useState<GitHubWorkspaceStatus | null>(null);
  const [ghCommitMsg, setGhCommitMsg] = useState('');
  const [ghConfirmPush, setGhConfirmPush] = useState(false);
  const [ghPushBusy, setGhPushBusy] = useState(false);
  const [ghActionNotice, setGhActionNotice] = useState('');
  const [connectors, setConnectors] = useState<ServiceConnectorRecord[]>([]);
  const [renderServices, setRenderServices] = useState<any[]>([]);
  const [vercelProjects, setVercelProjects] = useState<any[]>([]);
  const [selectedRenderSvc, setSelectedRenderSvc] = useState('');
  const [selectedVercelProj, setSelectedVercelProj] = useState('');
  const [deployLogsPreview, setDeployLogsPreview] = useState('');
  const [deployBusy, setDeployBusy] = useState(false);
  const [vaultSyncBusy, setVaultSyncBusy] = useState(false);
  const [vaultSyncNotice, setVaultSyncNotice] = useState('');

  // --- API Tester State ---
  const defaultApiBaseUrl = ((client as { baseUrl?: string } | undefined)?.baseUrl || 'http://127.0.0.1:43111').replace(/\/+$/, '');
  const [endpoints, setEndpoints] = useState<DiscoveredHttpEndpoint[]>([]);
  const [apiMethod, setApiMethod] = useState('GET');
  const [apiUrl, setApiUrl] = useState(`${defaultApiBaseUrl}/healthz`);
  const [apiHeadersJson, setApiHeadersJson] = useState('{}');
  const [apiBodyJson, setApiBodyJson] = useState('');
  const [apiSending, setApiSending] = useState(false);
  const [apiErr, setApiErr] = useState('');
  const [apiNeedsConfirm, setApiNeedsConfirm] = useState(false);
  const [apiResponse, setApiResponse] = useState<HttpRequestResult | null>(null);
  const [apiHistory, setApiHistory] = useState<HttpHistoryItem[]>([]);

  // --- DB Explorer State ---
  const [dbSavedConns, setDbSavedConns] = useState<SavedDbConnection[]>([]);
  const [dbDiscovered, setDbDiscovered] = useState<DiscoveredDbCandidate[]>([]);
  const [dbActiveTarget, setDbActiveTarget] = useState<{
    label: string;
    target: DbTargetRef;
  } | null>(null);
  const [dbConnName, setDbConnName] = useState('');
  const [dbConnKind, setDbConnKind] = useState('auto');
  const [dbConnUrl, setDbConnUrl] = useState('');
  const [dbTables, setDbTables] = useState<DbTableInfo[]>([]);
  const [dbSelectedTable, setDbSelectedTable] = useState<string | null>(null);
  const [dbRowsData, setDbRowsData] = useState<DbRowsResponse | null>(null);
  const [dbMaskSensitive, setDbMaskSensitive] = useState(true);
  const [dbSql, setDbSql] = useState('SELECT 1 AS ok;');
  const [dbQueryResult, setDbQueryResult] = useState<DbQueryResult | null>(null);
  const [dbLoading, setDbLoading] = useState(false);
  const [dbErr, setDbErr] = useState('');
  const [dbConfirmSql, setDbConfirmSql] = useState<string | null>(null);

  // --- .env Vault State ---
  const [vaultOverview, setVaultOverview] = useState<VaultEnvOverview | null>(null);
  const [vaultSelectedFile, setVaultSelectedFile] = useState('.env');
  const [vaultRevealedMap, setVaultRevealedMap] = useState<Record<string, string>>({});
  const [vaultKeyInput, setVaultKeyInput] = useState('');
  const [vaultValInput, setVaultValInput] = useState('');
  const [vaultShowInputVal, setVaultShowInputVal] = useState(false);
  const [vaultSyncExample, setVaultSyncExample] = useState(true);
  const [vaultEnsureGi, setVaultEnsureGi] = useState(true);
  const [vaultLeakReport, setVaultLeakReport] = useState<LeakScanReport | null>(null);
  const [vaultHookPath, setVaultHookPath] = useState<string | null>(null);
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultErr, setVaultErr] = useState('');

  // --- Rules & Docs State ---
  const [rulesContent, setRulesContent] = useState('');
  const [rulesPath, setRulesPath] = useState('.geminibots/rules.md');
  const [rulesBusy, setRulesBusy] = useState(false);
  const [rulesStatus, setRulesStatus] = useState('');
  const [docsMode, setDocsMode] = useState<'extract' | 'export_xlsx' | 'bundle_zip'>('extract');
  const [docsZipDest, setDocsZipDest] = useState('');
  const [docsBundleOutPath, setDocsBundleOutPath] = useState('out/bundle.zip');
  const [docsWorkspacePaths, setDocsWorkspacePaths] = useState('');
  const [docsExportOutPath, setDocsExportOutPath] = useState('out/export.xlsx');
  const [docsBusy, setDocsBusy] = useState(false);
  const [docsErr, setDocsErr] = useState('');
  const [docsResults, setDocsResults] = useState<BatchDocumentResultItem[]>([]);
  const [docsDragOver, setDocsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // --- Interactive Terminal State (F9) ---
  const [termShell, setTermShell] = useState<'powershell' | 'cmd'>('powershell');
  const [termOutput, setTermOutput] = useState<string>('');
  const [termInput, setTermInput] = useState<string>('');
  const [termStatus, setTermStatus] = useState<'disconnected' | 'connecting' | 'connected' | 'error'>('disconnected');
  const [termError, setTermError] = useState<string>('');
  const [termReconnectNonce, setTermReconnectNonce] = useState<number>(0);
  const termWsRef = useRef<WebSocket | null>(null);
  const termQueueRef = useRef<string[]>([]);
  const termViewportRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (!open || activeTab !== 'terminal') {
      if (termWsRef.current) {
        try {
          termWsRef.current.close();
        } catch {}
        termWsRef.current = null;
      }
      setTermStatus('disconnected');
      return;
    }

    if (typeof WebSocket === 'undefined') {
      setTermStatus('error');
      setTermError('WebSocket unavailable in this runtime.');
      return;
    }

    let cancelled = false;
    setTermError('');
    setTermStatus('connecting');
    const wsUrl = client.getTerminalWsUrl(workspaceRoot || '', termShell);

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err: any) {
      setTermStatus('error');
      setTermError(err?.message || 'Failed to open WebSocket terminal');
      return;
    }
    termWsRef.current = ws;

    const sendResize = () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const el = termViewportRef.current;
      const cols = el && el.clientWidth > 0 ? Math.max(60, Math.floor(el.clientWidth / 7.5)) : 120;
      const rows = el && el.clientHeight > 0 ? Math.max(16, Math.floor(el.clientHeight / 16)) : 28;
      try {
        ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      } catch {}
    };

    ws.onopen = () => {
      if (cancelled || termWsRef.current !== ws) return;
      setTermStatus('connected');
      setTermError('');
      sendResize();
      while (termQueueRef.current.length > 0) {
        const queued = termQueueRef.current.shift();
        if (queued !== undefined) {
          try {
            ws.send(JSON.stringify({ type: 'input', data: queued }));
          } catch {}
        }
      }
    };

    ws.onmessage = (ev) => {
      if (cancelled || termWsRef.current !== ws) return;
      try {
        const parsed = typeof ev.data === 'string' ? JSON.parse(ev.data) : null;
        if (parsed && parsed.type === 'output' && typeof parsed.data === 'string') {
          const cleanChunk = parsed.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
          setTermOutput((prev) => (prev + cleanChunk).slice(-50000));
        } else if (parsed && parsed.type === 'error') {
          const msg = String(parsed.message || parsed.error || 'Terminal session error');
          setTermError(msg);
          setTermOutput((prev) => (prev + `\n[error] ${msg}\n`).slice(-50000));
        } else if (parsed && parsed.type === 'exit') {
          setTermOutput((prev) => (prev + `\n[process exited (${parsed.code ?? 0})]\n`).slice(-50000));
        } else if (typeof ev.data === 'string') {
          setTermOutput((prev) => (prev + ev.data).slice(-50000));
        }
      } catch {
        if (typeof ev.data === 'string') {
          setTermOutput((prev) => (prev + ev.data).slice(-50000));
        }
      }
    };

    ws.onerror = () => {
      if (cancelled || termWsRef.current !== ws) return;
      setTermStatus('error');
      setTermError('Terminal WebSocket connection interrupted.');
    };

    ws.onclose = () => {
      if (cancelled || termWsRef.current !== ws) return;
      setTermStatus((prev) => (prev === 'error' ? 'error' : 'disconnected'));
    };

    const ro =
      typeof ResizeObserver !== 'undefined' && termViewportRef.current
        ? new ResizeObserver(() => sendResize())
        : null;
    if (ro && termViewportRef.current) {
      ro.observe(termViewportRef.current);
    }

    return () => {
      cancelled = true;
      ro?.disconnect();
      if (termWsRef.current === ws) {
        termWsRef.current = null;
      }
      try {
        ws.close();
      } catch {}
    };
  }, [open, activeTab, client, workspaceRoot, termShell, termReconnectNonce]);

  useEffect(() => {
    const el = termViewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [termOutput]);

  const sendTerminalCommand = (cmd: string) => {
    const line = cmd.endsWith('\n') ? cmd : `${cmd}\r\n`;
    const ws = termWsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data: line }));
    } else {
      termQueueRef.current.push(line);
      if (termStatus === 'disconnected' || termStatus === 'error') {
        setTermReconnectNonce((n) => n + 1);
      }
    }
  };

  const handleTerminalSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = termInput;
    if (!cmd.trim()) return;
    setTermOutput((prev) => (prev + `$ ${cmd}\n`).slice(-50000));
    sendTerminalCommand(cmd);
    setTermInput('');
  };

  const handleSendTerminalOutputToChat = () => {
    const snippet = termOutput.trim().slice(-4000);
    const header = snippet
      ? `Analyze and fix any errors in this ${termShell.toUpperCase()} terminal output${workspaceRoot ? ` (${workspaceRoot})` : ''}:`
      : `Inspect workspace terminal session (${termShell.toUpperCase()})${workspaceRoot ? ` at \`${workspaceRoot}\`` : ''} and diagnose recent build/test/runtime output.`;
    onSendPrompt(snippet ? `${header}\n\`\`\`\n${snippet}\n\`\`\`` : header);
  };

  // Reset workspace-scoped secrets and state whenever workspaceRoot changes
  useEffect(() => {
    setVaultOverview(null);
    setVaultSelectedFile('.env');
    setVaultRevealedMap({});
    setVaultLeakReport(null);
    setVaultHookPath(null);
    setVaultErr('');
    setCiRunsData(null);
    setCiDiag(null);
    setCiErr('');
    setEndpoints([]);
    setDbActiveTarget(null);
    setDbTables([]);
    setDbSelectedTable(null);
    setDbRowsData(null);
    setDbQueryResult(null);
    setDbConfirmSql(null);
    setDbErr('');
    setRulesContent('');
    setRulesStatus('');
    setDocsResults([]);
    setDocsErr('');
  }, [workspaceRoot]);

  useEffect(() => {
    if (dbConfirmSql === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDbConfirmSql(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dbConfirmSql]);

  // --- Loaders ---
  const loadPorts = useCallback(async () => {
    setPortsLoading(true);
    setPortsErr('');
    try {
      const res = await client.listPorts();
      setPorts(res.ports || []);
    } catch (err: any) {
      setPortsErr(err?.message || 'Failed to list listening ports');
    } finally {
      setPortsLoading(false);
    }
  }, [client]);

  const loadConnectorTargets = useCallback(async () => {
    try {
      const cRes = await client.listConnectors();
      const conns = cRes.connectors || [];
      setConnectors(conns);
      if (conns.some((c) => c.provider === 'render' && c.status === 'connected')) {
        const rs = await client.listRenderServices().catch(() => ({ services: [] }));
        const list = rs.services || [];
        setRenderServices(list);
        if (!selectedRenderSvc && list[0]?.service?.id) {
          setSelectedRenderSvc(list[0].service.id);
        }
      } else {
        setRenderServices([]);
      }
      if (conns.some((c) => c.provider === 'vercel' && c.status === 'connected')) {
        const vp = await client.listVercelProjects().catch(() => ({ projects: [] }));
        const list = vp.projects || [];
        setVercelProjects(list);
        if (!selectedVercelProj && (list[0]?.id || list[0]?.name)) {
          setSelectedVercelProj(list[0].id || list[0].name);
        }
      } else {
        setVercelProjects([]);
      }
    } catch {}
  }, [client, selectedRenderSvc, selectedVercelProj]);

  const loadCi = useCallback(async () => {
    if (!workspaceRoot) return;
    setCiLoading(true);
    setCiErr('');
    try {
      const [res, gs] = await Promise.all([
        client.listCiRuns(workspaceRoot),
        client.getGitHubWorkspaceStatus(workspaceRoot).catch(() => null),
      ]);
      setCiRunsData(res);
      setGhStatus(gs);
      await loadConnectorTargets();
    } catch (err: any) {
      setCiErr(err?.message || 'Failed to load GitHub Actions runs');
    } finally {
      setCiLoading(false);
    }
  }, [client, workspaceRoot, loadConnectorTargets]);

  const loadApiTesterData = useCallback(async () => {
    setApiErr('');
    try {
      const [epRes, histRes] = await Promise.all([
        workspaceRoot
          ? client.discoverHttpEndpoints(workspaceRoot).catch(() => ({ endpoints: [] }))
          : Promise.resolve({ endpoints: [] }),
        client.getHttpHistory(workspaceRoot, 30).catch(() => ({ history: [] })),
      ]);
      setEndpoints(epRes.endpoints || []);
      setApiHistory(histRes.history || []);
    } catch (err: any) {
      setApiErr(err?.message || 'Failed to load API Tester data');
    }
  }, [client, workspaceRoot]);

  const loadDbData = useCallback(async () => {
    setDbLoading(true);
    setDbErr('');
    try {
      const res = await client.listDbConnections(workspaceRoot);
      setDbSavedConns(res.connections || []);
      setDbDiscovered(res.discovered || []);
    } catch (err: any) {
      setDbErr(err?.message || 'Failed to list DB connections');
    } finally {
      setDbLoading(false);
    }
  }, [client, workspaceRoot]);

  const loadVaultData = useCallback(async () => {
    if (!workspaceRoot) return;
    setVaultBusy(true);
    setVaultErr('');
    try {
      const res = await client.getVaultEnv(workspaceRoot);
      setVaultOverview(res.overview);
      await loadConnectorTargets();
    } catch (err: any) {
      setVaultErr(err?.message || 'Failed to load .env Vault');
    } finally {
      setVaultBusy(false);
    }
  }, [client, workspaceRoot, loadConnectorTargets]);

  const handleGitCommitQuick = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceRoot || !ghCommitMsg.trim()) return;
    setGhPushBusy(true);
    setGhActionNotice('');
    try {
      await client.githubCommit({
        workspace_root: workspaceRoot,
        message: ghCommitMsg.trim(),
        stage_all: true,
      });
      setGhCommitMsg('');
      setGhActionNotice('Committed cleanly (Leak Guard passed).');
      await loadCi();
      onWorkspaceMutated?.();
    } catch (err: any) {
      setGhActionNotice(`Commit blocked: ${err?.message || 'Failed'}`);
    } finally {
      setGhPushBusy(false);
    }
  };

  const handleGitPushConfirmed = async () => {
    if (!workspaceRoot) return;
    setGhPushBusy(true);
    setGhActionNotice('');
    try {
      const res = await client.githubPush({
        workspace_root: workspaceRoot,
        confirmed: true,
      });
      setGhConfirmPush(false);
      setGhActionNotice(`Pushed to ${res.remote || 'origin'}/${res.branch || 'branch'}.`);
      await loadCi();
    } catch (err: any) {
      setGhActionNotice(`Push blocked: ${err?.message || 'Failed'}`);
    } finally {
      setGhPushBusy(false);
    }
  };

  const handleTriggerRenderDeploy = async () => {
    if (!selectedRenderSvc) return;
    setDeployBusy(true);
    setDeployLogsPreview('');
    try {
      const res = await client.triggerRenderDeploy({ service_id: selectedRenderSvc });
      setGhActionNotice(`Triggered Render deploy for ${selectedRenderSvc}.`);
      setDeployLogsPreview(JSON.stringify(res.deploy, null, 2));
    } catch (err: any) {
      setGhActionNotice(`Render deploy failed: ${err?.message || 'Error'}`);
    } finally {
      setDeployBusy(false);
    }
  };

  const handleTriggerVercelDeploy = async () => {
    if (!selectedVercelProj) return;
    setDeployBusy(true);
    setDeployLogsPreview('');
    try {
      const res = await client.triggerVercelDeploy({ project_name: selectedVercelProj, target: 'preview' });
      setGhActionNotice(`Triggered Vercel preview deploy for ${selectedVercelProj}.`);
      setDeployLogsPreview(JSON.stringify(res.deployment, null, 2));
    } catch (err: any) {
      setGhActionNotice(`Vercel deploy failed: ${err?.message || 'Error'}`);
    } finally {
      setDeployBusy(false);
    }
  };

  const handleSyncVaultToService = async (provider: 'render' | 'vercel') => {
    if (!workspaceRoot) return;
    const keys = [
      ...(vaultOverview?.files.find((f) => f.file === vaultSelectedFile)?.entries || []).map((e) => e.key),
      ...(vaultOverview?.vault_secrets || []).map((s) => s.key_name),
    ];
    const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
    if (uniqueKeys.length === 0) {
      setVaultSyncNotice('No keys in current Vault/env selection to sync.');
      return;
    }
    setVaultSyncBusy(true);
    setVaultSyncNotice('');
    try {
      if (provider === 'render') {
        if (!selectedRenderSvc) throw new Error('Select a Render service first');
        const res = await client.syncRenderEnvVars({
          service_id: selectedRenderSvc,
          secret_keys: uniqueKeys,
          workspace_root: workspaceRoot,
        });
        setVaultSyncNotice(`Synced ${res.synced_keys.length} key(s) to Render (${res.service_id}).`);
      } else {
        if (!selectedVercelProj) throw new Error('Select a Vercel project first');
        const res = await client.syncVercelEnvVars({
          project_id: selectedVercelProj,
          secret_keys: uniqueKeys,
          workspace_root: workspaceRoot,
        });
        setVaultSyncNotice(`Synced ${res.synced_keys.length} key(s) to Vercel (${res.project_id}).`);
      }
    } catch (err: any) {
      setVaultSyncNotice(`Sync failed: ${err?.message || 'Error'}`);
    } finally {
      setVaultSyncBusy(false);
    }
  };

  const loadRulesData = useCallback(async () => {
    if (!workspaceRoot) return;
    setRulesBusy(true);
    setRulesStatus('');
    try {
      const res = await client.getWorkspaceRules(workspaceRoot);
      setRulesPath(res.path || '.geminibots/rules.md');
      setRulesContent(res.content || '');
    } catch {
      // Keep default empty editor
    } finally {
      setRulesBusy(false);
    }
  }, [client, workspaceRoot]);

  useEffect(() => {
    if (!open) return;
    if (activeTab === 'ports') void loadPorts();
    else if (activeTab === 'ci') void loadCi();
    else if (activeTab === 'api') void loadApiTesterData();
    else if (activeTab === 'db') void loadDbData();
    else if (activeTab === 'vault') void loadVaultData();
    else if (activeTab === 'rules_docs') void loadRulesData();
  }, [
    open,
    activeTab,
    loadPorts,
    loadCi,
    loadApiTesterData,
    loadDbData,
    loadVaultData,
    loadRulesData,
  ]);

  // --- Handlers: Ports ---
  const handleProbePort = async (portNum: number, hostStr = probeHostInput) => {
    setPortsErr('');
    setPortActionStatus('');
    try {
      const res = await client.probePort({ port: portNum, host: hostStr.trim() || undefined });
      setProbeResult(res);
    } catch (err: any) {
      setPortsErr(err?.message || 'Failed to probe port');
    }
  };

  const handleKillPort = async (p: ListeningPortInfo) => {
    setPortsErr('');
    setPortActionStatus('');
    try {
      const res = await client.killPort({ pid: p.pid });
      setPortActionStatus(`Terminated ${res.process_name || 'process'} (PID ${res.pid}) on :${p.port}`);
      await loadPorts();
    } catch (err: any) {
      setPortsErr(err?.message || 'Failed to terminate process');
    }
  };

  // --- Handlers: CI ---
  const handleDiagnoseCiRun = async (runId: number) => {
    if (!workspaceRoot) return;
    setCiDiagLoading(runId);
    setCiErr('');
    try {
      const res = await client.diagnoseCiRun(runId, workspaceRoot);
      setCiDiag(res.diagnosis);
    } catch (err: any) {
      setCiErr(err?.message || 'Failed to diagnose CI run');
    } finally {
      setCiDiagLoading(null);
    }
  };

  // --- Handlers: API Tester ---
  const handleSendHttp = async (confirmed = false) => {
    setApiSending(true);
    setApiErr('');
    setApiNeedsConfirm(false);
    try {
      let parsedHeaders: Record<string, string> = {};
      if (apiHeadersJson.trim()) {
        let rawH: unknown;
        try {
          rawH = JSON.parse(apiHeadersJson);
        } catch {
          setApiErr('Headers must be a valid JSON object (e.g. {"Authorization": "Bearer ..."}).');
          return;
        }
        if (!rawH || typeof rawH !== 'object' || Array.isArray(rawH)) {
          setApiErr('Headers JSON must be a key/value object.');
          return;
        }
        for (const [k, v] of Object.entries(rawH)) {
          parsedHeaders[String(k)] = String(v);
        }
      }
      let jsonBody: unknown = undefined;
      let bodyText: string | undefined = undefined;
      if (apiBodyJson.trim() && !['GET', 'HEAD'].includes(apiMethod.toUpperCase())) {
        try {
          jsonBody = JSON.parse(apiBodyJson);
        } catch {
          bodyText = apiBodyJson;
        }
      }
      const res = await client.sendHttpRequest({
        workspace_root: workspaceRoot || undefined,
        method: apiMethod,
        url: apiUrl.trim(),
        headers: parsedHeaders,
        json_body: jsonBody,
        body_text: bodyText,
        confirmed,
      });
      setApiResponse(res);
      await loadApiTesterData();
    } catch (err: any) {
      const msg = err?.message || 'HTTP request failed';
      if (/confirmed:\s*true|explicit confirmation/i.test(msg)) {
        setApiNeedsConfirm(true);
      }
      setApiErr(msg);
    } finally {
      setApiSending(false);
    }
  };

  // --- Handlers: DB Explorer ---
  const openDbTarget = async (label: string, target: DbTargetRef) => {
    setDbActiveTarget({ label, target });
    setDbSelectedTable(null);
    setDbRowsData(null);
    setDbQueryResult(null);
    setDbErr('');
    setDbLoading(true);
    try {
      const res = await client.listDbTables(target);
      setDbTables(res.tables || []);
    } catch (err: any) {
      setDbErr(err?.message || 'Failed to inspect database tables');
      setDbTables([]);
    } finally {
      setDbLoading(false);
    }
  };

  const handleLoadTableRows = async (tableName: string, offset = 0) => {
    if (!dbActiveTarget) return;
    setDbSelectedTable(tableName);
    setDbErr('');
    setDbLoading(true);
    try {
      const res = await client.getDbRows({
        ...dbActiveTarget.target,
        table: tableName,
        limit: 50,
        offset,
      });
      setDbRowsData(res);
    } catch (err: any) {
      setDbErr(err?.message || 'Failed to load table rows');
    } finally {
      setDbLoading(false);
    }
  };

  const handleAddDbConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dbConnName.trim() || !dbConnUrl.trim()) return;
    setDbLoading(true);
    setDbErr('');
    try {
      const res = await client.createDbConnection({
        name: dbConnName.trim(),
        kind: dbConnKind === 'auto' ? undefined : dbConnKind,
        url: dbConnUrl.trim(),
        workspace_root: workspaceRoot || undefined,
      });
      setDbConnName('');
      setDbConnUrl('');
      await loadDbData();
      if (res.connection?.id) {
        await openDbTarget(res.connection.name, {
          connection_id: res.connection.id,
          workspace_root: workspaceRoot || undefined,
        });
      }
    } catch (err: any) {
      setDbErr(err?.message || 'Failed to save DB connection');
    } finally {
      setDbLoading(false);
    }
  };

  const executeDbSql = async (sqlToRun: string, confirmed: boolean) => {
    if (!dbActiveTarget) {
      setDbErr('Select or add a database connection first.');
      return;
    }
    setDbLoading(true);
    setDbErr('');
    try {
      const res = await client.runDbQuery(dbActiveTarget.target, sqlToRun, confirmed);
      setDbQueryResult(res);
      setDbConfirmSql(null);
      if (!res.read_only && dbSelectedTable) {
        await handleLoadTableRows(dbSelectedTable, dbRowsData?.offset ?? 0);
      }
    } catch (err: any) {
      if (
        err?.requires_confirmation ||
        /CONFIRMATION_REQUIRED|requires confirmed|requires confirmation/i.test(err?.message || '')
      ) {
        setDbConfirmSql(sqlToRun);
      } else {
        setDbErr(err?.message || 'SQL execution failed');
      }
    } finally {
      setDbLoading(false);
    }
  };

  const handleRunSqlClick = () => {
    const trimmed = dbSql.trim();
    if (!trimmed) return;
    if (isSqlPotentiallyMutating(trimmed)) {
      setDbConfirmSql(trimmed);
      return;
    }
    void executeDbSql(trimmed, false);
  };

  // --- Handlers: Vault ---
  const handleRevealKey = async (key: string, file?: string, vaultId?: string) => {
    if (!workspaceRoot) return;
    const mapKey = vaultId ? `vault:${vaultId}` : `${file || vaultSelectedFile}:${key}`;
    if (mapKey in vaultRevealedMap) {
      setVaultRevealedMap((prev) => {
        const next = { ...prev };
        delete next[mapKey];
        return next;
      });
      return;
    }
    setVaultErr('');
    try {
      const res = await client.revealVaultEnvKey(workspaceRoot, key, file, vaultId);
      setVaultRevealedMap((prev) => ({ ...prev, [mapKey]: res.value }));
    } catch (err: any) {
      setVaultErr(err?.message || `Failed to reveal ${key}`);
    }
  };

  const handleSaveVaultEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceRoot || !vaultKeyInput.trim()) return;
    setVaultBusy(true);
    setVaultErr('');
    try {
      const targetFile =
        vaultSelectedFile === '.env.example' ? '.env' : vaultSelectedFile || '.env';
      const res = await client.saveVaultEnv(
        workspaceRoot,
        [{ key: vaultKeyInput.trim(), value: vaultValInput }],
        targetFile,
        {
          sync_example: vaultSyncExample,
          ensure_gitignore: vaultEnsureGi,
          store_in_vault: true,
        },
      );
      setVaultOverview(res.overview);
      setVaultRevealedMap((prev) => {
        const next = { ...prev };
        delete next[`${targetFile}:${vaultKeyInput.trim()}`];
        return next;
      });
      setVaultKeyInput('');
      setVaultValInput('');
      onWorkspaceMutated?.();
    } catch (err: any) {
      setVaultErr(err?.message || 'Failed to save .env entry');
    } finally {
      setVaultBusy(false);
    }
  };

  const handleLeakScan = async () => {
    if (!workspaceRoot) return;
    setVaultBusy(true);
    setVaultErr('');
    try {
      const res = await client.scanSecretLeaks(workspaceRoot);
      setVaultLeakReport(res.report);
    } catch (err: any) {
      setVaultErr(err?.message || 'Failed to scan workspace for leaks');
    } finally {
      setVaultBusy(false);
    }
  };

  const handleTogglePrePushHook = async () => {
    if (!workspaceRoot) return;
    setVaultBusy(true);
    setVaultErr('');
    try {
      const shouldInstall = !vaultHookPath;
      const res = await client.togglePrePushHook(workspaceRoot, shouldInstall);
      const nowInstalled = res.installed ?? shouldInstall;
      setVaultHookPath(nowInstalled ? res.hook_path || 'pre-push' : null);
    } catch (err: any) {
      setVaultErr(err?.message || 'Failed to update git pre-push hook');
    } finally {
      setVaultBusy(false);
    }
  };

  // --- Handlers: Rules & Docs ---
  const handleSaveRules = async () => {
    if (!workspaceRoot) return;
    setRulesBusy(true);
    setRulesStatus('');
    try {
      const res = await client.saveWorkspaceRules(workspaceRoot, rulesContent);
      setRulesStatus(`Saved ${res.path} (${res.bytes} bytes)`);
      onWorkspaceMutated?.();
    } catch (err: any) {
      setRulesStatus(`Error: ${err?.message || 'Failed to save rules.md'}`);
    } finally {
      setRulesBusy(false);
    }
  };

  const handleExtractFilesList = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    setDocsBusy(true);
    setDocsErr('');
    try {
      if (arr.length === 1) {
        const res = await client.extractDocumentFile(arr[0], {
          workspace_root: workspaceRoot || undefined,
          extract_zip_to: docsZipDest.trim() || undefined,
        });
        setDocsResults([{ ok: true, document: res.document }]);
      } else {
        const res = await client.batchProcessDocuments(arr, {
          workspace_root: workspaceRoot || undefined,
          extract_zip_to: docsZipDest.trim() || undefined,
        });
        setDocsResults(res.results || []);
      }
      if (docsZipDest.trim()) {
        onWorkspaceMutated?.();
      }
    } catch (err: any) {
      setDocsErr(err?.message || 'Failed to inspect document(s)');
    } finally {
      setDocsBusy(false);
    }
  };

  const handleExtractWorkspacePaths = async () => {
    if (!workspaceRoot || !docsWorkspacePaths.trim()) return;
    const paths = docsWorkspacePaths
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (paths.length === 0) return;
    setDocsBusy(true);
    setDocsErr('');
    try {
      const res = await client.batchProcessDocuments({
        workspace_root: workspaceRoot,
        paths,
        extract_zip_to: docsZipDest.trim() || undefined,
      });
      setDocsResults(res.results || []);
      if (docsZipDest.trim()) {
        onWorkspaceMutated?.();
      }
    } catch (err: any) {
      setDocsErr(err?.message || 'Batch document extraction failed');
    } finally {
      setDocsBusy(false);
    }
  };

  const downloadExtractedCsv = (doc: DocumentExtractResult) => {
    const sheet = doc.sheets?.[0];
    if (!sheet) return;
    const csv = sheet.rows
      .map((row) =>
        row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(','),
      )
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${doc.filename.replace(/\.[^.]+$/, '') || 'sheet'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const apiResponseBytes = useMemo(() => {
    if (!apiResponse?.body_text) return 0;
    return new Blob([apiResponse.body_text]).size;
  }, [apiResponse]);

  const activeEnvFileSummary = useMemo(() => {
    if (!vaultOverview) return null;
    return (
      vaultOverview.files.find((f) => f.file === vaultSelectedFile) ||
      vaultOverview.files[0] ||
      null
    );
  }, [vaultOverview, vaultSelectedFile]);

  const effectiveEnvSelectedTab = activeEnvFileSummary?.file || vaultSelectedFile;

  const envEditorFileOptions = useMemo(() => {
    const map = new Map<string, string>(
      ENV_FILE_OPTIONS.map((o) => [o.value, o.label]),
    );
    for (const f of vaultOverview?.files || []) {
      if (!/^\.env\.(?:example|sample|template)$/i.test(f.file) && !map.has(f.file)) {
        map.set(f.file, f.file);
      }
    }
    return Array.from(map.entries()).map(([value, label]) => ({ value, label }));
  }, [vaultOverview]);

  const maskedDbQueryRows = useMemo(() => {
    if (!dbQueryResult?.rows?.length) return [];
    if (!dbMaskSensitive) return dbQueryResult.rows;
    return dbQueryResult.rows.map((row) => {
      const next: Record<string, unknown> = {};
      for (const [col, val] of Object.entries(row)) {
        next[col] = isSensitiveColumnName(col)
          ? maskSensitiveCellValue(col, val)
          : typeof val === 'string'
            ? maskSensitiveCellValue(col, val)
            : val;
      }
      return next;
    });
  }, [dbQueryResult, dbMaskSensitive]);

  if (!open) return null;

  return (
    <section
      data-testid="workbench-tools-drawer"
      aria-label="Developer Workbench Tools"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: 12,
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 12,
        minWidth: 0,
        maxHeight: '75vh',
        overflow: 'hidden',
      }}
    >
      {/* Header + Tab Strip */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          borderBottom: '1px solid var(--border)',
          paddingBottom: 8,
        }}
      >
        <div
          className="tab-bar"
          role="tablist"
          aria-label="Workbench tool tabs"
          style={{ flexWrap: 'wrap', borderRadius: 12 }}
        >
          {WORKBENCH_TABS.map(({ id, label, Icon }) => {
            const isSelected = activeTab === id;
            const tabLabel =
              id === 'ports'
                ? t('workbench.tabPorts')
                : id === 'api'
                  ? t('workbench.tabApi')
                  : id === 'terminal'
                    ? t('workbench.tabTerminal')
                    : label;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid={`workbench-tab-${id}`}
                className={`tab-btn ${isSelected ? 'active' : ''}`}
                onClick={() => selectTab(id)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
              >
                <Icon size={12} />
                <span>{tabLabel}</span>
              </button>
            );
          })}
        </div>

        {!embedded && (
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 26, padding: '0 8px' }}
            data-testid="workbench-close-btn"
            aria-label={t('workbench.close')}
            onClick={onClose}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Scrollable Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'grid', gap: 10 }}>
        {/* ================= 1. PORTS TAB ================= */}
        {activeTab === 'ports' && (
          <div data-testid="workbench-pane-ports" style={{ display: 'grid', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>Listening TCP Ports</strong>
                <span className="badge num-tabular">{ports.length}</span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <input
                  type="text"
                  className="studio-input compact"
                  style={{ width: 110 }}
                  value={probeHostInput}
                  onChange={(e) => setProbeHostInput(e.target.value)}
                  placeholder="127.0.0.1"
                  aria-label="Probe host"
                />
                <input
                  type="number"
                  className="studio-input compact"
                  style={{ width: 84 }}
                  data-testid="ports-probe-input"
                  value={probePortInput}
                  onChange={(e) => setProbePortInput(e.target.value)}
                  placeholder="3000"
                  aria-label="Probe port number"
                />
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 28, fontSize: 11.5 }}
                  data-testid="ports-probe-btn"
                  onClick={() => void handleProbePort(Number(probePortInput) || 3000)}
                >
                  Probe
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 28, fontSize: 11.5 }}
                  data-testid="ports-refresh-btn"
                  disabled={portsLoading}
                  onClick={() => void loadPorts()}
                >
                  <RefreshCw size={12} className={portsLoading ? 'studio-spin' : ''} /> Refresh
                </button>
              </div>
            </div>

            {probeResult && (
              <div
                data-testid="ports-probe-result"
                style={{
                  padding: '6px 10px',
                  borderRadius: 8,
                  background: probeResult.open ? 'var(--ok-soft)' : 'var(--danger-soft)',
                  fontSize: 12,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span className={`badge ${probeResult.open ? 'ok' : 'danger'}`}>
                  {probeResult.open ? 'OPEN' : 'CLOSED'}
                </span>
                <span style={{ fontFamily: 'var(--font-mono)' }}>
                  {probeResult.host}:{probeResult.port}
                </span>
                <span className="num-tabular" style={{ color: 'var(--text-muted)' }}>
                  {probeResult.latency_ms}ms
                </span>
              </div>
            )}

            {portActionStatus && (
              <div style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--ok-soft)', color: 'var(--ok)', fontSize: 12 }}>
                {portActionStatus}
              </div>
            )}
            {portsErr && (
              <div role="alert" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
                {portsErr}
              </div>
            )}

            {ports.length === 0 ? (
              <div style={{ padding: 14, borderRadius: 9, background: 'var(--chrome)', color: 'var(--text-muted)', fontSize: 12 }}>
                {portsLoading ? 'Scanning active OS listening ports...' : 'No listening TCP ports found.'}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 6 }}>
                {ports.map((p) => (
                  <div
                    key={`${p.port}:${p.pid}`}
                    data-testid={`port-row-${p.port}-${p.pid}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                      padding: '7px 10px',
                      borderRadius: 9,
                      background: 'var(--chrome)',
                      border: '1px solid var(--border)',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="badge blue num-tabular">:{p.port}</span>
                      <strong>{p.process_name}</strong>
                      <span className="badge num-tabular">PID {p.pid}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                        {p.local_address}
                      </span>
                      {p.is_preview && (
                        <span className="badge ok" data-testid={`port-preview-tag-${p.port}`}>
                          Preview
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11 }}
                        data-testid={`port-probe-${p.port}`}
                        onClick={() => void handleProbePort(p.port)}
                      >
                        Probe
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11, color: 'var(--danger)' }}
                        data-testid={`port-kill-${p.pid}`}
                        disabled={p.pid <= 4}
                        onClick={() => void handleKillPort(p)}
                      >
                        Kill
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ================= 2. CI TAB ================= */}
        {activeTab === 'ci' && (
          <div data-testid="workbench-pane-ci" style={{ display: 'grid', gap: 10 }}>
            {!workspaceRoot ? (
              <div style={{ padding: 14, borderRadius: 9, background: 'var(--chrome)', color: 'var(--text-muted)', fontSize: 12 }}>
                Select a workspace folder with a GitHub remote to inspect CI runs.
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <GitBranch size={14} color="var(--accent-blue)" />
                    <strong style={{ fontSize: 12.5 }}>
                      {ciRunsData?.repo ? `${ciRunsData.repo.owner}/${ciRunsData.repo.repo}` : 'GitHub Actions CI'}
                    </strong>
                    {ciRunsData && (
                      <span className={`badge ${ciRunsData.auth_configured ? 'ok' : 'warn'}`}>
                        {ciRunsData.auth_configured ? 'Token Ready' : 'Public Read-Only'}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="pill-btn"
                    style={{ minHeight: 26, fontSize: 11.5 }}
                    data-testid="ci-refresh-btn"
                    disabled={ciLoading}
                    onClick={() => void loadCi()}
                  >
                    <RefreshCw size={12} className={ciLoading ? 'studio-spin' : ''} /> Refresh
                  </button>
                </div>

                {ciErr && (
                  <div role="alert" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
                    {ciErr}
                  </div>
                )}

                {ciRunsData?.workflows && ciRunsData.workflows.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {ciRunsData.workflows.map((wf) => (
                      <span key={wf.file} className="badge" style={{ fontFamily: 'var(--font-mono)' }}>
                        {wf.name} ({wf.jobs.join(', ') || 'jobs'})
                      </span>
                    ))}
                  </div>
                )}

                {ciRunsData?.runs && ciRunsData.runs.length === 0 ? (
                  <div style={{ padding: 12, borderRadius: 9, background: 'var(--chrome)', color: 'var(--text-muted)', fontSize: 12 }}>
                    No workflow runs returned for this repository.
                  </div>
                ) : (
                  <div style={{ display: 'grid', gap: 6 }}>
                    {(ciRunsData?.runs || []).map((run) => {
                      const conclusion = run.conclusion || run.status || 'unknown';
                      const isOk = conclusion === 'success';
                      const isFail = ['failure', 'timed_out', 'cancelled', 'action_required'].includes(conclusion);
                      return (
                        <div
                          key={run.id}
                          data-testid={`ci-run-row-${run.id}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                            padding: '7px 10px',
                            borderRadius: 9,
                            background: 'var(--chrome)',
                            border: '1px solid var(--border)',
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                            <span className={`badge ${isOk ? 'ok' : isFail ? 'danger' : 'warn'}`}>
                              {conclusion}
                            </span>
                            <strong>{run.display_title || run.name || `Run #${run.id}`}</strong>
                            {run.head_branch && (
                              <span className="badge" style={{ fontFamily: 'var(--font-mono)' }}>
                                {run.head_branch}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="pill-btn primary"
                            style={{ minHeight: 25, fontSize: 11.5 }}
                            data-testid={`ci-diagnose-${run.id}`}
                            disabled={ciDiagLoading === run.id}
                            onClick={() => void handleDiagnoseCiRun(run.id)}
                          >
                            {ciDiagLoading === run.id ? 'Diagnosing...' : 'Diagnose'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {ciDiag && (
                  <div
                    data-testid="ci-diagnosis-card"
                    style={{
                      display: 'grid',
                      gap: 8,
                      padding: 10,
                      borderRadius: 10,
                      background: 'var(--chrome)',
                      border: '1px solid var(--border-strong)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontSize: 12.5 }}>Diagnosis · Run #{ciDiag.run_id}</strong>
                        <span className={`badge ${ciDiag.conclusion === 'success' ? 'ok' : 'danger'}`}>
                          {ciDiag.conclusion || ciDiag.status}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="pill-btn primary"
                        style={{ minHeight: 26, fontSize: 11.5 }}
                        data-testid="ci-fix-with-bot-btn"
                        onClick={() => {
                          const stepsTxt = ciDiag.failed_steps
                            .map((s) => `- ${s.job || 'job'} / ${s.name || 'step'} (${s.conclusion || 'failure'})`)
                            .join('\n');
                          const hintsTxt = ciDiag.workspace_hints
                            .map((h) => `- ${h.path}${h.line ? `:${h.line}` : ''}: ${h.message}`)
                            .join('\n');
                          const errsTxt = ciDiag.error_lines.slice(0, 10).join('\n');
                          onSendPrompt(
                            [
                              `Fix GitHub Actions CI Run #${ciDiag.run_id} failure (${ciDiag.repo.owner}/${ciDiag.repo.repo}):`,
                              stepsTxt ? `Failed steps:\n${stepsTxt}` : '',
                              hintsTxt ? `Suspect workspace files:\n${hintsTxt}` : '',
                              errsTxt ? `Error lines:\n\`\`\`\n${errsTxt}\n\`\`\`` : '',
                            ]
                              .filter(Boolean)
                              .join('\n\n'),
                          );
                        }}
                      >
                        <Wrench size={12} /> Fix with Bot
                      </button>
                    </div>

                    {ciDiag.failed_steps.length > 0 && (
                      <div style={{ display: 'grid', gap: 4 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Failed Steps:</div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {ciDiag.failed_steps.map((st, idx) => (
                            <span key={idx} className="badge danger">
                              {st.job ? `${st.job}: ` : ''}{st.name}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {ciDiag.workspace_hints.length > 0 && (
                      <div style={{ display: 'grid', gap: 4 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Suspect Workspace Files:</div>
                        {ciDiag.workspace_hints.map((h, idx) => (
                          <div
                            key={idx}
                            style={{
                              padding: '5px 8px',
                              borderRadius: 7,
                              background: 'var(--surface)',
                              fontFamily: 'var(--font-mono)',
                              fontSize: 11.5,
                            }}
                          >
                            <span className="badge blue" style={{ marginRight: 6 }}>
                              {h.path}{h.line ? `:${h.line}` : ''}
                            </span>
                            <span>{h.message}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {ciDiag.error_lines.length > 0 && (
                      <pre className="diff-view" style={{ maxHeight: 160, margin: 0 }}>
                        {ciDiag.error_lines.join('\n')}
                      </pre>
                    )}
                  </div>
                )}

                {/* R6: GitHub Commit / Gated Push & Render / Vercel Quick Deploy */}
                <div
                  data-testid="ci-service-deploy-card"
                  style={{
                    display: 'grid',
                    gap: 8,
                    padding: 10,
                    borderRadius: 10,
                    background: 'var(--chrome)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                      <ConnectorLogo id="github" name="GitHub" size={18} />
                      <strong style={{ fontSize: 12.5 }}>Git Commit, Gated Push &amp; Cloud Deploy</strong>
                    </div>
                    {ghStatus?.branch && (
                      <span className="badge blue" style={{ fontFamily: 'var(--font-mono)' }}>
                        {ghStatus.branch} ({ghStatus.dirty_count} change{ghStatus.dirty_count === 1 ? '' : 's'})
                      </span>
                    )}
                  </div>

                  {ghStatus?.is_git && (
                    <form onSubmit={handleGitCommitQuick} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <input
                        className="studio-input compact"
                        style={{ flex: '1 1 200px' }}
                        data-testid="ci-git-commit-input"
                        placeholder="Commit message (Leak Guard checked)"
                        value={ghCommitMsg}
                        onChange={(e) => setGhCommitMsg(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="pill-btn"
                        disabled={ghPushBusy || !ghCommitMsg.trim()}
                        data-testid="ci-git-commit-btn"
                      >
                        <Save size={12} /> Commit
                      </button>
                      {!ghConfirmPush ? (
                        <button
                          type="button"
                          className="pill-btn primary"
                          disabled={ghPushBusy}
                          data-testid="ci-git-push-btn"
                          onClick={() => setGhConfirmPush(true)}
                        >
                          <Upload size={12} /> Push Branch...
                        </button>
                      ) : (
                        <div style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                          <button
                            type="button"
                            className="pill-btn primary"
                            disabled={ghPushBusy}
                            data-testid="ci-git-push-confirm-btn"
                            onClick={() => void handleGitPushConfirmed()}
                          >
                            Confirm Push to Origin
                          </button>
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => setGhConfirmPush(false)}
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </form>
                  )}

                  {(renderServices.length > 0 || vercelProjects.length > 0) && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      {renderServices.length > 0 && (
                        <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <StudioSelect
                            ariaLabel="Render Service"
                            value={selectedRenderSvc}
                            onChange={setSelectedRenderSvc}
                            options={renderServices.map((s) => ({
                              value: s.service?.id || s.id || '',
                              label: `Render: ${s.service?.name || s.name || s.id}`,
                            }))}
                          />
                          <button
                            type="button"
                            className="pill-btn primary"
                            disabled={deployBusy || !selectedRenderSvc}
                            onClick={() => void handleTriggerRenderDeploy()}
                          >
                            <ConnectorLogo id="render" name="Render" size={16} /> Deploy Render
                          </button>
                        </div>
                      )}
                      {vercelProjects.length > 0 && (
                        <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <StudioSelect
                            ariaLabel="Vercel Project"
                            value={selectedVercelProj}
                            onChange={setSelectedVercelProj}
                            options={vercelProjects.map((p) => ({
                              value: p.name || p.id || '',
                              label: `Vercel: ${p.name || p.id}`,
                            }))}
                          />
                          <button
                            type="button"
                            className="pill-btn primary"
                            disabled={deployBusy || !selectedVercelProj}
                            onClick={() => void handleTriggerVercelDeploy()}
                          >
                            <ConnectorLogo id="vercel" name="Vercel" size={16} /> Deploy Vercel
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {ghActionNotice && (
                    <div style={{ fontSize: 12, color: ghActionNotice.includes('blocked') || ghActionNotice.includes('failed') ? 'var(--danger)' : 'var(--ok)' }}>
                      {ghActionNotice}
                    </div>
                  )}
                  {deployLogsPreview && (
                    <pre className="diff-view" style={{ maxHeight: 120, margin: 0 }}>
                      {deployLogsPreview}
                    </pre>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* ================= 3. API TESTER TAB ================= */}
        {activeTab === 'api' && (
          <div data-testid="workbench-pane-api" style={{ display: 'grid', gap: 10 }}>
            {endpoints.length > 0 && (
              <div style={{ display: 'grid', gap: 5 }}>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Discovered Workspace Endpoints ({endpoints.length})
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxHeight: 84, overflowY: 'auto' }}>
                  {endpoints.slice(0, 30).map((ep, idx) => (
                    <button
                      key={`${ep.method}:${ep.path}:${idx}`}
                      type="button"
                      data-testid="api-endpoint-pill"
                      className="starter-chip"
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 11, padding: '4px 9px' }}
                      onClick={() => {
                        if (ep.method !== 'ANY') setApiMethod(ep.method);
                        let base = 'http://127.0.0.1:3000';
                        try {
                          const parsed = new URL(apiUrl);
                          base = `${parsed.protocol}//${parsed.host}`;
                        } catch {}
                        setApiUrl(ep.path.startsWith('http') ? ep.path : `${base}${ep.path.startsWith('/') ? ep.path : `/${ep.path}`}`);
                      }}
                    >
                      <strong style={{ color: 'var(--accent-blue)', marginRight: 5 }}>{ep.method}</strong>
                      <span>{ep.path}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Request Builder (Zero native select controls!) */}
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ width: 112 }}>
                <StudioSelect
                  value={apiMethod}
                  options={HTTP_METHOD_OPTIONS}
                  onChange={setApiMethod}
                  ariaLabel="HTTP method"
                  compact
                  testId="api-method-select"
                />
              </div>
              <input
                type="text"
                className="studio-input compact"
                style={{ flex: '1 1 240px', fontFamily: 'var(--font-mono)' }}
                data-testid="api-url-input"
                aria-label="HTTP request URL"
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
                placeholder={`${defaultApiBaseUrl}/healthz`}
              />
              <button
                type="button"
                className="pill-btn primary"
                style={{ minHeight: 29, fontSize: 12 }}
                data-testid="api-send-btn"
                disabled={apiSending || !apiUrl.trim()}
                onClick={() => void handleSendHttp(false)}
              >
                <Send size={12} /> {apiSending ? t('common.loading') : t('composer.send')}
              </button>
            </div>

            <div className="grid-2">
              <div style={{ display: 'grid', gap: 4 }}>
                <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Headers (JSON)</label>
                <textarea
                  className="studio-input"
                  rows={3}
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}
                  data-testid="api-headers-input"
                  value={apiHeadersJson}
                  onChange={(e) => setApiHeadersJson(e.target.value)}
                  placeholder='{"Authorization": "Bearer ..."}'
                />
              </div>
              <div style={{ display: 'grid', gap: 4 }}>
                <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Body (JSON or Text)</label>
                <textarea
                  className="studio-input"
                  rows={3}
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}
                  data-testid="api-body-input"
                  value={apiBodyJson}
                  onChange={(e) => setApiBodyJson(e.target.value)}
                  placeholder='{"hello": "world"}'
                />
              </div>
            </div>

            {apiErr && (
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
                <span>{apiErr}</span>
                {apiNeedsConfirm && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 24, fontSize: 11 }}
                    onClick={() => void handleSendHttp(true)}
                  >
                    Confirm &amp; Send Remote HTTP
                  </button>
                )}
              </div>
            )}

            {apiResponse && (
              <div
                data-testid="api-response-viewer"
                style={{
                  display: 'grid',
                  gap: 6,
                  padding: 10,
                  borderRadius: 10,
                  background: 'var(--chrome)',
                  border: '1px solid var(--border)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className={`badge num-tabular ${apiResponse.ok ? 'ok' : 'danger'}`}>
                    HTTP {apiResponse.status}
                  </span>
                  <span className="badge num-tabular">{apiResponse.duration_ms} ms</span>
                  <span className="badge num-tabular">{apiResponseBytes} bytes</span>
                </div>
                {apiResponse.headers && Object.keys(apiResponse.headers).length > 0 && (
                  <details style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    <summary style={{ cursor: 'pointer' }}>
                      Response Headers ({Object.keys(apiResponse.headers).length})
                    </summary>
                    <pre className="diff-view" style={{ maxHeight: 110, margin: '4px 0 0' }}>
                      {JSON.stringify(apiResponse.headers, null, 2)}
                    </pre>
                  </details>
                )}
                <pre className="diff-view" style={{ maxHeight: 190, margin: 0 }}>
                  {apiResponse.body_json !== null && apiResponse.body_json !== undefined
                    ? JSON.stringify(apiResponse.body_json, null, 2)
                    : apiResponse.body_text || '(empty body)'}
                </pre>
              </div>
            )}

            {apiHistory.length > 0 && (
              <div data-testid="api-history-list" style={{ display: 'grid', gap: 5 }}>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Request History</div>
                {apiHistory.slice(0, 10).map((item) => (
                  <div
                    key={item.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '5px 8px',
                      borderRadius: 8,
                      background: 'var(--chrome)',
                      border: '1px solid var(--border)',
                      fontSize: 11.5,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setApiMethod(item.method);
                        setApiUrl(item.url);
                        setApiBodyJson(item.body_text || '');
                        setApiHeadersJson(
                          item.headers && Object.keys(item.headers).length > 0
                            ? JSON.stringify(item.headers, null, 2)
                            : '{}',
                        );
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--text)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        cursor: 'pointer',
                        minWidth: 0,
                        flex: 1,
                        textAlign: 'left',
                      }}
                    >
                      <span className="badge blue">{item.method}</span>
                      <span className={`badge num-tabular ${(item.status ?? 500) < 400 ? 'ok' : 'danger'}`}>
                        {item.status ?? 'ERR'}
                      </span>
                      <span style={{ fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {item.url}
                      </span>
                      <span className="num-tabular" style={{ color: 'var(--text-subtle)' }}>
                        {item.duration_ms}ms
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete history item ${item.url}`}
                      onClick={async () => {
                        await client.deleteHttpHistory(item.id);
                        await loadApiTesterData();
                      }}
                      style={{ border: 'none', background: 'transparent', color: 'var(--text-subtle)', cursor: 'pointer' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ================= 4. DB EXPLORER TAB ================= */}
        {activeTab === 'db' && (
          <div data-testid="workbench-pane-db" style={{ display: 'grid', gap: 10 }}>
            <form
              onSubmit={handleAddDbConnection}
              data-testid="db-add-conn-form"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                flexWrap: 'wrap',
                padding: 8,
                borderRadius: 9,
                background: 'var(--chrome)',
                border: '1px solid var(--border)',
              }}
            >
              <input
                className="studio-input compact"
                style={{ flex: '0 1 130px', minWidth: 110 }}
                data-testid="db-conn-name-input"
                value={dbConnName}
                onChange={(e) => setDbConnName(e.target.value)}
                placeholder="Connection name"
              />
              <div style={{ width: 132 }}>
                <StudioSelect
                  value={dbConnKind}
                  options={DB_KIND_OPTIONS}
                  onChange={setDbConnKind}
                  ariaLabel="Database kind"
                  compact
                  testId="db-conn-kind-select"
                />
              </div>
              <input
                className="studio-input compact privacy-sensitive"
                style={{ flex: '1 1 200px', fontFamily: 'var(--font-mono)' }}
                data-testid="db-conn-url-input"
                value={dbConnUrl}
                onChange={(e) => setDbConnUrl(e.target.value)}
                placeholder="postgres://user:pass@host/db or app.sqlite"
              />
              <button
                type="submit"
                className="pill-btn primary"
                style={{ minHeight: 28, fontSize: 11.5 }}
                data-testid="db-conn-add-btn"
                disabled={dbLoading || !dbConnName.trim() || !dbConnUrl.trim()}
              >
                <Plus size={12} /> Connect
              </button>
            </form>

            {dbErr && (
              <div role="alert" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
                {dbErr}
              </div>
            )}

            {/* Connections & Discovered DB Pills */}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {dbSavedConns.map((c) => {
                const isSelected = dbActiveTarget?.target.connection_id === c.id;
                return (
                  <div
                    key={c.id}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '3px 8px',
                      borderRadius: 999,
                      border: `1px solid ${isSelected ? 'var(--accent-blue)' : 'var(--border)'}`,
                      background: isSelected ? 'var(--accent-blue-soft)' : 'var(--chrome)',
                      fontSize: 11.5,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        void openDbTarget(c.name, {
                          connection_id: c.id,
                          workspace_root: workspaceRoot || undefined,
                        })
                      }
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--text)',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: 0,
                      }}
                    >
                      <Database size={11} />
                      <span>{c.name}</span>
                      <span className="privacy-sensitive" style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                        ({c.masked_url})
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete connection ${c.name}`}
                      onClick={async () => {
                        await client.deleteDbConnection(c.id);
                        if (dbActiveTarget?.target.connection_id === c.id) {
                          setDbActiveTarget(null);
                          setDbTables([]);
                          setDbSelectedTable(null);
                          setDbRowsData(null);
                          setDbQueryResult(null);
                        }
                        await loadDbData();
                      }}
                      style={{ border: 'none', background: 'transparent', color: 'var(--text-subtle)', cursor: 'pointer', padding: 0 }}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                );
              })}

              {dbDiscovered.map((d, idx) => {
                const isSelected = dbActiveTarget?.label === d.name;
                return (
                  <button
                    key={`${d.name}:${idx}`}
                    type="button"
                    className={`pill-btn ${isSelected ? 'primary' : ''}`}
                    style={{ minHeight: 26, fontSize: 11.5 }}
                    onClick={() => {
                      if (
                        !d.raw_ref &&
                        d.source !== 'workspace_file' &&
                        d.name !== '.env:DATABASE_URL'
                      ) {
                        setDbConnName(d.name);
                        setDbConnKind(d.kind === 'postgres' ? 'postgres' : 'sqlite');
                        setDbConnUrl(d.path_or_masked_url);
                        setDbErr(
                          `Discovered ${d.name} has masked credentials; enter the full connection URL above and click Connect.`,
                        );
                        return;
                      }
                      void openDbTarget(d.name, {
                        url: d.raw_ref || (d.source === 'workspace_file' ? d.path_or_masked_url : undefined),
                        kind: d.kind,
                        workspace_root: workspaceRoot || undefined,
                      });
                    }}
                  >
                    <Database size={11} />
                    <span>{d.name}</span>
                    <span className="badge">{d.kind}</span>
                  </button>
                );
              })}
            </div>

            {dbActiveTarget && (
              <div style={{ display: 'grid', gap: 10 }}>
                {/* Table Explorer */}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Tables:</span>
                  {dbTables.length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--text-subtle)' }}>No tables found</span>
                  ) : (
                    dbTables.map((t) => (
                      <button
                        key={`${t.schema}.${t.name}`}
                        type="button"
                        data-testid={`db-table-item-${t.name}`}
                        className={`pill-btn ${dbSelectedTable === t.name ? 'primary' : ''}`}
                        style={{ minHeight: 25, fontSize: 11.5 }}
                        onClick={() => void handleLoadTableRows(t.name, 0)}
                      >
                        <Table2 size={11} />
                        <span>{t.name}</span>
                        {t.row_count !== null && (
                          <span className="badge num-tabular">{t.row_count}</span>
                        )}
                      </button>
                    ))
                  )}
                </div>

                {/* Selected Table Columns Schema */}
                {dbSelectedTable && (() => {
                  const tbl = dbTables.find((t) => t.name === dbSelectedTable);
                  if (!tbl || !tbl.columns?.length) return null;
                  return (
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Schema:</span>
                      {tbl.columns.map((c) => (
                        <span key={c.name} className="badge" style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
                          {c.primary_key ? 'PK ' : ''}{c.name}: {c.data_type || 'TEXT'}
                        </span>
                      ))}
                    </div>
                  );
                })()}

                {/* Row Viewer */}
                {dbRowsData && (
                  <div
                    data-testid="db-row-viewer"
                    style={{
                      display: 'grid',
                      gap: 6,
                      padding: 8,
                      borderRadius: 9,
                      background: 'var(--chrome)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontSize: 12 }}>{dbRowsData.table}</strong>
                        <span className="badge num-tabular">{dbRowsData.total_count} rows</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 24, fontSize: 11 }}
                          disabled={dbLoading || dbRowsData.offset <= 0}
                          onClick={() =>
                            void handleLoadTableRows(
                              dbRowsData.table,
                              Math.max(0, dbRowsData.offset - dbRowsData.limit),
                            )
                          }
                        >
                          Prev
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 24, fontSize: 11 }}
                          disabled={
                            dbLoading ||
                            dbRowsData.offset + dbRowsData.rows.length >= dbRowsData.total_count
                          }
                          onClick={() =>
                            void handleLoadTableRows(
                              dbRowsData.table,
                              dbRowsData.offset + dbRowsData.limit,
                            )
                          }
                        >
                          Next
                        </button>
                        <button
                          type="button"
                          aria-pressed={dbMaskSensitive}
                          className={`pill-btn ${dbMaskSensitive ? 'primary' : ''}`}
                          style={{ minHeight: 24, fontSize: 11 }}
                          data-testid="db-mask-toggle"
                          onClick={() => setDbMaskSensitive((v) => !v)}
                        >
                          {dbMaskSensitive ? <EyeOff size={11} /> : <Eye size={11} />}
                          {dbMaskSensitive ? 'Sensitive Masked' : 'Mask Off'}
                        </button>
                      </div>
                    </div>
                    <div style={{ overflowX: 'auto', maxHeight: 200 }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5, fontFamily: 'var(--font-mono)' }}>
                        <thead>
                          <tr>
                            {dbRowsData.columns.map((col) => (
                              <th
                                key={col}
                                style={{
                                  textAlign: 'left',
                                  padding: '4px 8px',
                                  borderBottom: '1px solid var(--border-strong)',
                                  color: 'var(--text-muted)',
                                }}
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {dbRowsData.rows.length === 0 ? (
                            <tr>
                              <td
                                colSpan={Math.max(1, dbRowsData.columns.length)}
                                style={{ padding: '8px 10px', color: 'var(--text-muted)' }}
                              >
                                Table is empty (0 rows).
                              </td>
                            </tr>
                          ) : (
                            dbRowsData.rows.map((row, rIdx) => (
                              <tr key={rIdx}>
                                {dbRowsData.columns.map((col) => {
                                  const masked = dbMaskSensitive
                                    ? maskSensitiveCellValue(col, row[col])
                                    : row[col] === null || row[col] === undefined
                                      ? 'NULL'
                                      : typeof row[col] === 'string'
                                        ? row[col]
                                        : JSON.stringify(row[col]);
                                  const isSensCol = isSensitiveColumnName(col);
                                  return (
                                    <td
                                      key={col}
                                      className={isSensCol ? 'privacy-sensitive' : ''}
                                      style={{
                                        padding: '4px 8px',
                                        borderBottom: '1px solid var(--border)',
                                        maxWidth: 220,
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      {masked}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Safe SQL Runner */}
                <div data-testid="db-sql-runner" style={{ display: 'grid', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <label style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>SQL Query Runner</label>
                    <button
                      type="button"
                      className="pill-btn primary"
                      style={{ minHeight: 26, fontSize: 11.5 }}
                      data-testid="db-sql-run-btn"
                      disabled={dbLoading || !dbSql.trim()}
                      onClick={handleRunSqlClick}
                    >
                      <Play size={11} /> Run SQL
                    </button>
                  </div>
                  <textarea
                    className="studio-input"
                    rows={3}
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                    data-testid="db-sql-input"
                    value={dbSql}
                    onChange={(e) => setDbSql(e.target.value)}
                    placeholder="SELECT * FROM users LIMIT 20;"
                  />
                  {dbQueryResult && (
                    <div
                      data-testid="db-sql-result"
                      style={{
                        padding: 8,
                        borderRadius: 8,
                        background: 'var(--chrome)',
                        border: '1px solid var(--border)',
                        fontSize: 11.5,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, marginBottom: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span className={`badge ${dbQueryResult.read_only ? 'ok' : 'warn'}`}>
                          {dbQueryResult.read_only ? 'Read-Only' : 'Mutating'}
                        </span>
                        <span className="badge num-tabular">
                          {dbQueryResult.read_only
                            ? `${dbQueryResult.rows.length} row(s)`
                            : `${dbQueryResult.rows_affected} affected`}
                        </span>
                        {dbQueryResult.rows.length > 0 && (
                          <button
                            type="button"
                            className={`pill-btn ${dbMaskSensitive ? 'primary' : ''}`}
                            style={{ minHeight: 22, fontSize: 10.5 }}
                            onClick={() => setDbMaskSensitive((v) => !v)}
                          >
                            {dbMaskSensitive ? <EyeOff size={10} /> : <Eye size={10} />}
                            {dbMaskSensitive ? 'Masked' : 'Raw'}
                          </button>
                        )}
                      </div>
                      {maskedDbQueryRows.length > 0 && (
                        <pre className="diff-view" style={{ maxHeight: 160, margin: 0 }}>
                          {JSON.stringify(maskedDbQueryRows, null, 2)}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Mutating SQL Confirm Dialog */}
            {dbConfirmSql !== null && (
              <div
                className="modal-backdrop"
                data-testid="db-mutating-confirm-dialog"
                role="dialog"
                aria-modal="true"
                aria-label="Confirm Mutating SQL Query"
                onClick={(e) => {
                  if (e.target === e.currentTarget) setDbConfirmSql(null);
                }}
              >
                <div className="modal-dialog" style={{ maxWidth: 480, display: 'grid', gap: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <AlertTriangle size={16} color="var(--warn)" />
                    <strong style={{ fontSize: 14 }}>Confirm Mutating SQL Execution</strong>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                    This query may modify or delete database records. Confirm before executing against{' '}
                    <strong>{dbActiveTarget?.label}</strong>:
                  </div>
                  <pre className="diff-view" style={{ maxHeight: 140, margin: 0 }}>
                    {dbConfirmSql}
                  </pre>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="pill-btn"
                      data-testid="db-mutating-cancel-btn"
                      onClick={() => setDbConfirmSql(null)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="pill-btn primary"
                      data-testid="db-mutating-confirm-btn"
                      disabled={dbLoading}
                      onClick={() => void executeDbSql(dbConfirmSql, true)}
                    >
                      Confirm &amp; Execute
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ================= 5. .ENV VAULT TAB ================= */}
        {activeTab === 'vault' && (
          <div data-testid="workbench-pane-vault" style={{ display: 'grid', gap: 10 }}>
            {!workspaceRoot ? (
              <div style={{ padding: 14, borderRadius: 9, background: 'var(--chrome)', color: 'var(--text-muted)', fontSize: 12 }}>
                Select a workspace folder to manage .env variables and scan for secret leaks.
              </div>
            ) : (
              <>
                {vaultErr && (
                  <div role="alert" style={{ padding: '6px 10px', borderRadius: 8, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
                    {vaultErr}
                  </div>
                )}

                {vaultOverview && !vaultOverview.gitignore.protected && (
                  <div
                    className="safety-warning-banner"
                    data-testid="vault-gitignore-warning"
                    role="alert"
                    style={{ margin: 0 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                      <ShieldAlert size={14} color="var(--warn)" />
                      <strong>.gitignore does not protect .env files</strong>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Missing rules: {vaultOverview.gitignore.missing_rules.join(', ')}
                    </div>
                  </div>
                )}

                {vaultOverview?.example_diff &&
                  (vaultOverview.example_diff.missing_in_example.length > 0 ||
                    vaultOverview.example_diff.missing_in_env.length > 0) && (
                    <div
                      style={{
                        padding: '6px 10px',
                        borderRadius: 8,
                        background: 'var(--accent-blue-soft)',
                        fontSize: 11.5,
                        color: 'var(--text)',
                      }}
                    >
                      {vaultOverview.example_diff.missing_in_example.length > 0 && (
                        <div>
                          Missing in <code>.env.example</code>:{' '}
                          {vaultOverview.example_diff.missing_in_example.join(', ')}
                        </div>
                      )}
                      {vaultOverview.example_diff.missing_in_env.length > 0 && (
                        <div>
                          Missing in local <code>.env</code>:{' '}
                          {vaultOverview.example_diff.missing_in_env.join(', ')}
                        </div>
                      )}
                    </div>
                  )}

                {/* Toolbar: Leak Scan + Pre-Push Hook */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div className="tab-bar" role="tablist" aria-label=".env files">
                    {(vaultOverview?.files.length
                      ? vaultOverview.files.map((f) => f.file)
                      : ['.env']
                    ).map((fname) => (
                      <button
                        key={fname}
                        type="button"
                        role="tab"
                        aria-selected={effectiveEnvSelectedTab === fname}
                        className={`tab-btn ${effectiveEnvSelectedTab === fname ? 'active' : ''}`}
                        onClick={() => setVaultSelectedFile(fname)}
                      >
                        {fname}
                      </button>
                    ))}
                  </div>

                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ minHeight: 27, fontSize: 11.5 }}
                      data-testid="vault-leak-scan-btn"
                      disabled={vaultBusy}
                      onClick={() => void handleLeakScan()}
                    >
                      <Search size={12} /> Pre-Push Leak Scan
                    </button>
                    <button
                      type="button"
                      className={`pill-btn ${vaultHookPath ? 'primary' : ''}`}
                      style={{ minHeight: 27, fontSize: 11.5 }}
                      data-testid="vault-prepush-hook-btn"
                      disabled={vaultBusy}
                      onClick={() => void handleTogglePrePushHook()}
                    >
                      <ShieldCheck size={12} />
                      {vaultHookPath ? 'Uninstall Pre-Push Hook' : 'Install Pre-Push Hook'}
                    </button>
                  </div>
                </div>

                {vaultHookPath && (
                  <div style={{ fontSize: 11.5, color: 'var(--ok)', fontFamily: 'var(--font-mono)' }}>
                    Hook ready: {vaultHookPath}
                  </div>
                )}

                {vaultLeakReport && (
                  <div
                    data-testid="vault-leak-report"
                    style={{
                      display: 'grid',
                      gap: 6,
                      padding: 9,
                      borderRadius: 9,
                      background: vaultLeakReport.ok ? 'var(--ok-soft)' : 'var(--danger-soft)',
                      border: `1px solid ${vaultLeakReport.ok ? 'rgba(52,211,153,0.35)' : 'rgba(248,113,113,0.4)'}`,
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {vaultLeakReport.ok ? (
                        <CheckCircle2 size={14} color="var(--ok)" />
                      ) : (
                        <AlertTriangle size={14} color="var(--danger)" />
                      )}
                      <strong>
                        {vaultLeakReport.ok
                          ? 'Pre-Push Leak Scan Clean (0 secrets or tracked .env files)'
                          : `Leak Scan Flagged ${vaultLeakReport.findings.length} finding(s), ${vaultLeakReport.tracked_env_files.length} tracked .env file(s)`}
                      </strong>
                    </div>
                    {vaultLeakReport.tracked_env_files.map((tf) => (
                      <div key={tf} style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
                        Tracked .env in git: {tf}
                      </div>
                    ))}
                    {vaultLeakReport.findings.map((f, idx) => (
                      <div key={idx} style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
                        {f.file}:{f.line} — {f.rule} (<code>{f.preview_masked}</code>)
                      </div>
                    ))}
                  </div>
                )}

                {/* Add / Edit Variable Form */}
                <form
                  onSubmit={handleSaveVaultEntry}
                  data-testid="vault-add-form"
                  style={{
                    display: 'grid',
                    gap: 8,
                    padding: 9,
                    borderRadius: 9,
                    background: 'var(--chrome)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <div style={{ width: 136 }}>
                      <StudioSelect
                        value={
                          envEditorFileOptions.some((o) => o.value === vaultSelectedFile)
                            ? vaultSelectedFile
                            : '.env'
                        }
                        options={envEditorFileOptions}
                        onChange={setVaultSelectedFile}
                        ariaLabel="Target .env file"
                        compact
                        testId="vault-file-select"
                      />
                    </div>
                    <input
                      className="studio-input compact"
                      style={{ flex: '1 1 140px', fontFamily: 'var(--font-mono)' }}
                      data-testid="vault-key-input"
                      value={vaultKeyInput}
                      onChange={(e) => setVaultKeyInput(e.target.value)}
                      placeholder="KEY_NAME"
                    />
                    <div style={{ flex: '1 1 180px', display: 'flex', gap: 4 }}>
                      <input
                        type={vaultShowInputVal ? 'text' : 'password'}
                        className="studio-input compact privacy-sensitive"
                        style={{ flex: 1, fontFamily: 'var(--font-mono)' }}
                        data-testid="vault-value-input"
                        value={vaultValInput}
                        onChange={(e) => setVaultValInput(e.target.value)}
                        placeholder="Secret value"
                      />
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 28, padding: '0 8px' }}
                        onClick={() => setVaultShowInputVal((v) => !v)}
                        aria-label="Toggle secret value visibility"
                      >
                        {vaultShowInputVal ? <EyeOff size={12} /> : <Eye size={12} />}
                      </button>
                    </div>
                    <button
                      type="submit"
                      className="pill-btn primary"
                      style={{ minHeight: 28, fontSize: 11.5 }}
                      data-testid="vault-save-btn"
                      disabled={vaultBusy || !vaultKeyInput.trim()}
                    >
                      <Save size={12} /> Save Variable
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-muted)' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={vaultSyncExample}
                        onChange={(e) => setVaultSyncExample(e.target.checked)}
                      />
                      Sync keys to .env.example
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={vaultEnsureGi}
                        onChange={(e) => setVaultEnsureGi(e.target.checked)}
                      />
                      Ensure .gitignore protects .env*
                    </label>
                  </div>
                </form>

                {/* .env Variables Table */}
                <div
                  data-testid="vault-env-table"
                  style={{
                    borderRadius: 9,
                    border: '1px solid var(--border)',
                    background: 'var(--chrome)',
                    overflow: 'hidden',
                  }}
                >
                  {!activeEnvFileSummary || activeEnvFileSummary.entries.length === 0 ? (
                    <div style={{ padding: 12, color: 'var(--text-muted)', fontSize: 12 }}>
                      No variables found in {vaultSelectedFile}. Add one above.
                    </div>
                  ) : (
                    <div style={{ display: 'grid' }}>
                      {activeEnvFileSummary.entries.map((entry) => {
                        const revealKey = `${activeEnvFileSummary.file}:${entry.key}`;
                        const revealedVal = vaultRevealedMap[revealKey];
                        const isRevealed = revealKey in vaultRevealedMap;
                        const isExampleFile = /^\.env\.(?:example|sample|template)$/i.test(
                          activeEnvFileSummary.file,
                        );
                        return (
                          <div
                            key={revealKey}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              padding: '6px 10px',
                              borderBottom: '1px solid var(--border)',
                              fontSize: 12,
                              fontFamily: 'var(--font-mono)',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                              <strong style={{ color: 'var(--accent-blue)' }}>{entry.key}</strong>
                              <span
                                className="privacy-sensitive"
                                style={{
                                  color: entry.is_empty ? 'var(--text-subtle)' : 'var(--text)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {entry.is_empty
                                  ? '(empty)'
                                  : isRevealed
                                    ? revealedVal
                                    : entry.masked_value || '••••••••'}
                              </span>
                            </div>
                            <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ minHeight: 23, padding: '0 7px', fontSize: 11 }}
                                onClick={() => setVaultKeyInput(entry.key)}
                                title={`Edit ${entry.key}`}
                              >
                                Edit
                              </button>
                              {isExampleFile ? (
                                <span className="badge">Example</span>
                              ) : (
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 23, padding: '0 8px', fontSize: 11 }}
                                  data-testid={`vault-reveal-${entry.key}`}
                                  onClick={() =>
                                    void handleRevealKey(entry.key, activeEnvFileSummary.file)
                                  }
                                >
                                  {isRevealed ? <EyeOff size={11} /> : <Eye size={11} />}
                                  {isRevealed ? 'Hide' : 'Reveal'}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {vaultOverview && vaultOverview.vault_secrets.length > 0 && (
                  <div
                    data-testid="vault-dpapi-secrets"
                    style={{
                      display: 'grid',
                      gap: 4,
                      padding: 8,
                      borderRadius: 9,
                      border: '1px solid var(--border)',
                      background: 'var(--chrome)',
                    }}
                  >
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Encrypted DPAPI Vault Backup ({vaultOverview.vault_secrets.length})
                    </div>
                    {vaultOverview.vault_secrets.map((vs) => {
                      const mapKey = `vault:${vs.id}`;
                      const isRev = mapKey in vaultRevealedMap;
                      return (
                        <div
                          key={vs.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 11.5,
                            fontFamily: 'var(--font-mono)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            <strong>{vs.key_name}</strong>
                            <span className="privacy-sensitive" style={{ color: 'var(--text-muted)' }}>
                              {isRev ? vaultRevealedMap[mapKey] : vs.masked_preview}
                            </span>
                            {vs.notes && <span className="badge">{vs.notes}</span>}
                          </div>
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ minHeight: 22, padding: '0 7px', fontSize: 10.5 }}
                            onClick={() => void handleRevealKey(vs.key_name, undefined, vs.id)}
                          >
                            {isRev ? 'Hide' : 'Reveal'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {(renderServices.length > 0 || vercelProjects.length > 0) && (
                  <div
                    data-testid="vault-env-sync-card"
                    style={{
                      display: 'grid',
                      gap: 8,
                      padding: 9,
                      borderRadius: 9,
                      border: '1px solid var(--border)',
                      background: 'var(--chrome)',
                    }}
                  >
                    <strong style={{ fontSize: 12 }}>Sync Encrypted Vault Env Vars (Server-Side)</strong>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      Pushes keys from your selected env/Vault directly to connected hosts without exposing plaintext values in the UI.
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      {renderServices.length > 0 && (
                          <button
                          type="button"
                          className="pill-btn primary"
                          style={{ minHeight: 26, fontSize: 11.5 }}
                          disabled={vaultSyncBusy || !selectedRenderSvc}
                          data-testid="vault-sync-render-btn"
                          onClick={() => void handleSyncVaultToService('render')}
                        >
                          <ConnectorLogo id="render" name="Render" size={15} /> Sync to Render ({selectedRenderSvc})
                        </button>
                      )}
                      {vercelProjects.length > 0 && (
                        <button
                          type="button"
                          className="pill-btn primary"
                          style={{ minHeight: 26, fontSize: 11.5 }}
                          disabled={vaultSyncBusy || !selectedVercelProj}
                          data-testid="vault-sync-vercel-btn"
                          onClick={() => void handleSyncVaultToService('vercel')}
                        >
                          <ConnectorLogo id="vercel" name="Vercel" size={15} /> Sync to Vercel ({selectedVercelProj})
                        </button>
                      )}
                    </div>
                    {vaultSyncNotice && (
                      <div style={{ fontSize: 11.5, color: vaultSyncNotice.startsWith('Sync failed') ? 'var(--danger)' : 'var(--ok)' }}>
                        {vaultSyncNotice}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ================= 6. RULES & DOCS TAB ================= */}
        {activeTab === 'rules_docs' && (
          <div data-testid="workbench-pane-rules-docs" style={{ display: 'grid', gap: 12 }}>
            {/* .geminibots/rules.md Live Editor */}
            <div
              style={{
                display: 'grid',
                gap: 6,
                padding: 10,
                borderRadius: 10,
                background: 'var(--chrome)',
                border: '1px solid var(--border)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <BookOpen size={13} color="var(--accent-blue)" />
                  <strong style={{ fontSize: 12.5 }}>Workspace Rules ({rulesPath})</strong>
                </div>
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ minHeight: 26, fontSize: 11.5 }}
                  data-testid="workspace-rules-save-btn"
                  disabled={!workspaceRoot || rulesBusy}
                  onClick={() => void handleSaveRules()}
                >
                  <Save size={11} /> {rulesBusy ? 'Saving...' : 'Save Rules'}
                </button>
              </div>
              <textarea
                className="studio-input"
                rows={5}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
                data-testid="workspace-rules-editor"
                disabled={!workspaceRoot}
                value={rulesContent}
                onChange={(e) => {
                  setRulesContent(e.target.value);
                  if (rulesStatus) setRulesStatus('');
                }}
                placeholder={
                  workspaceRoot
                    ? '# Project Rules\n- Always run tests before reporting done.'
                    : 'Select a workspace folder to edit .geminibots/rules.md'
                }
              />
              {rulesStatus && (
                <div style={{ fontSize: 11.5, color: rulesStatus.startsWith('Error:') ? 'var(--danger)' : 'var(--ok)' }}>
                  {rulesStatus}
                </div>
              )}
            </div>

            {/* Batch Documents Inspector / Converter Dropzone */}
            <div
              style={{
                display: 'grid',
                gap: 8,
                padding: 10,
                borderRadius: 10,
                background: 'var(--chrome)',
                border: '1px solid var(--border)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <FileSpreadsheet size={14} color="var(--accent-blue)" />
                  <strong style={{ fontSize: 12.5 }}>Batch Document Inspector &amp; Converter</strong>
                </div>

                {/* Action Mode Tabs (extract / export_xlsx / bundle_zip) */}
                <div className="tab-bar" role="tablist" aria-label="Document action mode">
                  {(['extract', 'export_xlsx', 'bundle_zip'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="tab"
                      aria-selected={docsMode === m}
                      data-testid={`docs-mode-${m}`}
                      className={`tab-btn ${docsMode === m ? 'active' : ''}`}
                      onClick={() => setDocsMode(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <div
                data-testid="docs-dropzone"
                onDragOver={(e) => {
                  e.preventDefault();
                  setDocsDragOver(true);
                }}
                onDragLeave={() => setDocsDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDocsDragOver(false);
                  if (e.dataTransfer?.files?.length) {
                    void handleExtractFilesList(e.dataTransfer.files);
                  }
                }}
                onClick={() => fileInputRef.current?.click()}
                style={{
                  padding: '14px 12px',
                  borderRadius: 9,
                  border: `1px dashed ${docsDragOver ? 'var(--accent-blue)' : 'var(--border-strong)'}`,
                  background: docsDragOver ? 'var(--accent-blue-soft)' : 'var(--surface)',
                  textAlign: 'center',
                  cursor: 'pointer',
                  display: 'grid',
                  gap: 4,
                  justifyItems: 'center',
                }}
              >
                <Upload size={16} color="var(--accent-blue)" />
                <div style={{ fontSize: 12 }}>
                  Drop <code>.xlsx</code>, <code>.pdf</code>, <code>.docx</code>, or <code>.zip</code> files here, or click to browse
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".xlsx,.xls,.ods,.csv,.tsv,.pdf,.docx,.zip,.txt,.json,.md"
                  style={{ display: 'none' }}
                  data-testid="docs-file-input"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      void handleExtractFilesList(e.target.files);
                      e.target.value = '';
                    }
                  }}
                />
              </div>

              {docsMode === 'extract' && workspaceRoot && (
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <input
                      className="studio-input compact"
                      style={{ flex: '1 1 200px', fontFamily: 'var(--font-mono)' }}
                      data-testid="docs-workspace-paths-input"
                      value={docsWorkspacePaths}
                      onChange={(e) => setDocsWorkspacePaths(e.target.value)}
                      placeholder="Workspace relative paths (e.g. docs/spec.pdf, data/budget.xlsx)"
                    />
                    <input
                      className="studio-input compact"
                      style={{ flex: '0 1 180px', fontFamily: 'var(--font-mono)' }}
                      data-testid="docs-zip-dest-input"
                      value={docsZipDest}
                      onChange={(e) => setDocsZipDest(e.target.value)}
                      placeholder="Extract ZIP to (optional)"
                    />
                    <button
                      type="button"
                      className="pill-btn primary"
                      style={{ minHeight: 28, fontSize: 11.5 }}
                      disabled={docsBusy || !docsWorkspacePaths.trim()}
                      onClick={() => void handleExtractWorkspacePaths()}
                    >
                      Batch Extract
                    </button>
                  </div>
                </div>
              )}

              {docsMode === 'export_xlsx' && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    className="studio-input compact"
                    style={{ flex: '1 1 200px', fontFamily: 'var(--font-mono)' }}
                    value={docsExportOutPath}
                    onChange={(e) => setDocsExportOutPath(e.target.value)}
                    placeholder="out/export.xlsx"
                  />
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 28, fontSize: 11.5 }}
                    data-testid="docs-export-xlsx-btn"
                    onClick={() => {
                      const extractedPreview = docsResults
                        .filter((r) => r.ok && r.document)
                        .map((r) => `Source ${r.document!.filename}:\n${r.document!.text.slice(0, 1200)}`)
                        .join('\n\n');
                      onSendPrompt(
                        `Use process_document (action: "generate_xlsx", output_path: "${docsExportOutPath.trim() || 'out/export.xlsx'}") to generate a clean .xlsx workbook.${extractedPreview ? `\n\nUse this extracted source data:\n${extractedPreview}` : ''}`,
                      );
                    }}
                  >
                    <FileSpreadsheet size={12} /> Generate .xlsx with Bot
                  </button>
                </div>
              )}

              {docsMode === 'bundle_zip' && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    className="studio-input compact"
                    style={{ flex: '1 1 180px', fontFamily: 'var(--font-mono)' }}
                    value={docsBundleOutPath}
                    onChange={(e) => setDocsBundleOutPath(e.target.value)}
                    placeholder="out/bundle.zip"
                  />
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 28, fontSize: 11.5 }}
                    data-testid="docs-bundle-zip-btn"
                    onClick={() =>
                      onSendPrompt(
                        `Bundle the key workspace deliverables${docsWorkspacePaths.trim() ? ` (${docsWorkspacePaths.trim()})` : ''} into "${docsBundleOutPath.trim() || 'out/bundle.zip'}" in the workspace and verify the archive contents.`,
                      )
                    }
                  >
                    <FileArchive size={12} /> Bundle ZIP with Bot
                  </button>
                </div>
              )}

              {docsErr && (
                <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>{docsErr}</div>
              )}

              {docsResults.length > 0 && (
                <div data-testid="docs-results-list" style={{ display: 'grid', gap: 8 }}>
                  {docsResults.map((item, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: 8,
                        borderRadius: 8,
                        background: 'var(--surface)',
                        border: '1px solid var(--border)',
                        display: 'grid',
                        gap: 6,
                      }}
                    >
                      {!item.ok || !item.document ? (
                        <div style={{ color: 'var(--danger)', fontSize: 12 }}>
                          {item.filename || item.path || 'File'}: {item.error || 'Extraction failed'}
                        </div>
                      ) : (
                        <>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span className="badge blue">{item.document.format.toUpperCase()}</span>
                              <strong style={{ fontSize: 12 }}>{item.document.filename}</strong>
                              <span className="badge num-tabular">{item.document.size_bytes} B</span>
                            </div>
                            <div style={{ display: 'flex', gap: 6 }}>
                              {item.document.sheets && item.document.sheets.length > 0 && (
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 23, fontSize: 11 }}
                                  onClick={() => downloadExtractedCsv(item.document!)}
                                >
                                  <Download size={11} /> CSV
                                </button>
                              )}
                              <button
                                type="button"
                                className="pill-btn primary"
                                style={{ minHeight: 23, fontSize: 11 }}
                                onClick={() =>
                                  onSendPrompt(
                                    `Analyze extracted document \`${item.document!.filename}\` (${item.document!.format}):\n\`\`\`\n${item.document!.text.slice(0, 3000)}\n\`\`\``,
                                  )
                                }
                              >
                                <Send size={11} /> Send to Bot
                              </button>
                            </div>
                          </div>
                          {item.document.entries && item.document.entries.length > 0 && (
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                              ZIP entries ({item.document.entries.length}):{' '}
                              {item.document.entries.slice(0, 8).map((e) => e.name).join(', ')}
                            </div>
                          )}
                          <pre className="diff-view" style={{ maxHeight: 130, margin: 0 }}>
                            {item.document.text || '(no text content extracted)'}
                          </pre>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= 7. INTERACTIVE TERMINAL TAB ================= */}
        {activeTab === 'terminal' && (
          <div data-testid="workbench-pane-terminal" style={{ display: 'grid', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 12.5 }}>Interactive Shell</strong>
                <div style={{ display: 'inline-flex', gap: 4 }} role="group" aria-label="Shell runtime selector">
                  <button
                    type="button"
                    aria-pressed={termShell === 'powershell'}
                    className={`pill-btn ${termShell === 'powershell' ? 'primary' : ''}`}
                    style={{ minHeight: 24, fontSize: 11, padding: '0 9px' }}
                    data-testid="terminal-shell-powershell-btn"
                    onClick={() => setTermShell('powershell')}
                  >
                    PowerShell
                  </button>
                  <button
                    type="button"
                    aria-pressed={termShell === 'cmd'}
                    className={`pill-btn ${termShell === 'cmd' ? 'primary' : ''}`}
                    style={{ minHeight: 24, fontSize: 11, padding: '0 9px' }}
                    data-testid="terminal-shell-cmd-btn"
                    onClick={() => setTermShell('cmd')}
                  >
                    CMD
                  </button>
                </div>
                <span
                  className={`badge ${termStatus === 'connected' ? 'ok' : termStatus === 'error' ? 'danger' : ''}`}
                  data-testid="terminal-connection-badge"
                >
                  {termStatus === 'connected'
                    ? 'Connected'
                    : termStatus === 'connecting'
                      ? 'Connecting...'
                      : termStatus === 'error'
                        ? 'Error'
                        : 'Disconnected'}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 24, fontSize: 11 }}
                  onClick={() => setTermReconnectNonce((n) => n + 1)}
                >
                  <RefreshCw size={11} /> Reconnect
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 24, fontSize: 11 }}
                  onClick={() => setTermOutput('')}
                >
                  Clear
                </button>
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ minHeight: 24, fontSize: 11 }}
                  data-testid="terminal-fix-error-btn"
                  title="Send captured terminal output / errors to chat bot"
                  onClick={handleSendTerminalOutputToChat}
                >
                  <Send size={11} /> Send Output to Chat
                </button>
              </div>
            </div>

            {termError && (
              <div className="badge danger" style={{ justifySelf: 'start' }}>
                <AlertTriangle size={12} /> {termError}
              </div>
            )}

            <pre
              ref={termViewportRef}
              className="terminal-shell-output"
              data-testid="workbench-terminal-output"
            >
              {termOutput || `[${termShell}] Ready in ${workspaceRoot || 'workspace'}. Run a command below...`}
            </pre>

            <form
              onSubmit={handleTerminalSubmit}
              style={{ display: 'flex', gap: 6, alignItems: 'center' }}
            >
              <input
                type="text"
                className="studio-input compact"
                style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 12 }}
                data-testid="workbench-terminal-input"
                placeholder={`Run ${termShell === 'powershell' ? 'PowerShell' : 'CMD'} command...`}
                value={termInput}
                onChange={(e) => setTermInput(e.target.value)}
              />
              <button
                type="submit"
                className="pill-btn primary"
                style={{ minHeight: 30, padding: '0 12px' }}
                data-testid="workbench-terminal-run-btn"
              >
                <Play size={12} /> Run
              </button>
            </form>
          </div>
        )}
      </div>
    </section>
  );
};

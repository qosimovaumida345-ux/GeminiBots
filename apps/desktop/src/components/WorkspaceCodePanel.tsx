import React, { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { hljs } from '../lib/markdown';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Crosshair,
  Edit3,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  GitCompareArrows,
  Globe,
  PanelLeft,
  Play,
  RefreshCw,
  Save,
  Square,
  Terminal,
  WrapText,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentCodeCursor,
  FolderTreeNode,
  InlineAiPatchResult,
  PermissionProfile,
  PreviewStatus,
  RunFileDiffItem,
  RuntimeApiClient,
  TerminalExecResult,
  UndoRunResult,
} from '../lib/runtime';
import {
  collectWorkspacePaths,
  scanContentForRisks,
  type SafetyRiskItem,
} from '../lib/safetyGuard';
import { VisualDiffPanel } from './VisualDiffPanel';
import { WorkbenchToolsDrawer, type WorkbenchTabId } from './WorkbenchToolsDrawer';
import { useI18n } from '../lib/i18n';

export interface ChangedFileEntry {
  unifiedDiff?: string;
  addedLines?: number;
  removedLines?: number;
  content?: string;
  beforeContent?: string;
  changedAtMs?: number;
}

interface Props {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  tree: FolderTreeNode | null;
  activeFilePath: string | null;
  changedFiles: Record<string, ChangedFileEntry>;
  highlightRange: { start: number; end: number } | null;
  agentCursors?: AgentCodeCursor[];
  selectedModelId?: string;
  selectedProviderId?: string;
  permissionProfile?: PermissionProfile;
  conversationId?: string | null;
  activeRunId?: string | null;
  latestRunId?: string | null;
  requestedTab?: 'code' | 'diff' | 'preview' | 'tools' | null;
  requestedToolsTab?: WorkbenchTabId | null;
  tabNonce?: number;
  codeRefreshNonce?: number;
  onTabConsumed?: () => void;
  onSelectFile: (path: string) => void;
  onRefreshTree: () => Promise<void>;
  onSendSnippetToChat: (snippetPrompt: string) => void;
  onDispatchSnippetToChat?: (snippetPrompt: string) => void;
  onPickWorkspace: () => void;
  onClose: () => void;
  onUndoComplete?: (result: UndoRunResult) => void;
  onRulesMutated?: () => void;
  onPreviewUrlChange?: (url: string | null) => void;
  onConflictsResolved?: () => void;
}

interface FloatingDiffHunk {
  header: string;
  startLine: number;
  endLine: number;
  lines: string[];
}

export const ACCEPTED_DIFF_STORAGE_KEY = 'geminibots.accepted_diff_keys.v1';

function hashDiffFingerprint(raw: string): string {
  const s = String(raw || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${s.length}:${(h >>> 0).toString(16)}`;
}

export function buildPersistentDiffKey(
  workspaceRoot: string | null | undefined,
  runId: string | null | undefined,
  filePath: string | null | undefined,
  rawDiff: string,
): string {
  const normWs = String(workspaceRoot || '').trim().replace(/\\/g, '/').toLowerCase();
  const normFile = String(filePath || '').trim().replace(/\\/g, '/');
  return `${normWs}::${runId || 'changed'}::${normFile}::${hashDiffFingerprint(rawDiff)}`;
}

function loadAcceptedDiffKeys(): Record<string, boolean> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(ACCEPTED_DIFF_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const map: Record<string, boolean> = {};
    for (const k of parsed.slice(-500)) {
      if (typeof k === 'string' && k) map[k] = true;
    }
    return map;
  } catch {
    return {};
  }
}

function persistAcceptedDiffKeys(map: Record<string, boolean>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const keys = Object.keys(map).filter((k) => map[k]).slice(-500);
    window.localStorage.setItem(ACCEPTED_DIFF_STORAGE_KEY, JSON.stringify(keys));
  } catch {}
}

export function extractFocusedTerminalError(cmd: string, result: TerminalExecResult): string {
  const rawStderr = String(result.stderr ?? result.stderr_preview ?? '').trim();
  const rawStdout = String(result.stdout ?? result.stdout_preview ?? '').trim();
  const combined = String(result.full_log || [rawStderr, rawStdout].filter(Boolean).join('\n')).trim();
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const errorLines = lines.filter((l) => /(?:error|fail|not ok|exception|traceback|panic|assert|enoent)/i.test(l));
  const selected =
    errorLines.length > 0
      ? lines.slice(Math.max(0, lines.indexOf(errorLines[0]) - 2), lines.indexOf(errorLines[0]) + 16)
      : lines.slice(-18);
  const excerpt = selected.slice(-18).join('\n').slice(0, 850) || 'Command failed with non-zero exit code.';
  const code = result.exit_code ?? (result.timed_out ? 'timeout' : 'error');
  return `Terminal error from \`${cmd}\` (exit ${code}) — diagnose and fix:\n\`\`\`\n${excerpt}\n\`\`\`\n`;
}

function parseFloatingDiffHunks(unifiedDiff?: string | null): FloatingDiffHunk[] {
  const raw = String(unifiedDiff || '').trim();
  if (!raw) return [];
  const rawLines = raw.split(/\r?\n/);
  const hunks: FloatingDiffHunk[] = [];
  let current: FloatingDiffHunk | null = null;

  for (const line of rawLines) {
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('diff --git') || line.startsWith('index ')) {
      continue;
    }
    const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/.exec(line);
    if (m) {
      if (current) hunks.push(current);
      const newStart = Math.max(1, Number(m[3] || 1));
      const newCount = Math.max(1, Number(m[4] || 1));
      current = {
        header: line,
        startLine: newStart,
        endLine: newStart + newCount - 1,
        lines: [line],
      };
      continue;
    }
    if (!current) {
      current = {
        header: '@@ -1,1 +1,1 @@',
        startLine: 1,
        endLine: 30,
        lines: [],
      };
    }
    current.lines.push(line);
  }
  if (current) hunks.push(current);
  return hunks;
}

function detectLang(path: string | null): string | null {
  if (!path) return null;
  const ext = path.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    rs: 'rust',
    py: 'python',
    json: 'json',
    css: 'css',
    scss: 'scss',
    html: 'xml',
    xml: 'xml',
    svg: 'xml',
    md: 'markdown',
    sql: 'sql',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'ini',
    sh: 'bash',
    ps1: 'powershell',
  };
  const cand = map[ext];
  return cand && hljs.getLanguage(cand) ? cand : null;
}

function renderHighlightedLine(line: string, lang: string | null): string {
  if (!line) return '&nbsp;';
  if (!lang) {
    return line
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  try {
    const html = hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ['span'],
      ALLOWED_ATTR: ['class'],
    });
  } catch {
    return line
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}

function sanitizePreviewUrl(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {}
  return '';
}

export const WorkspaceCodePanel: React.FC<Props> = ({
  client,
  workspaceRoot,
  tree,
  activeFilePath,
  changedFiles,
  highlightRange,
  agentCursors = [],
  selectedModelId,
  selectedProviderId,
  permissionProfile = 'ask_every_time',
  conversationId = null,
  activeRunId = null,
  latestRunId = null,
  requestedTab,
  requestedToolsTab = null,
  tabNonce,
  codeRefreshNonce = 0,
  onTabConsumed,
  onSelectFile,
  onRefreshTree,
  onSendSnippetToChat,
  onDispatchSnippetToChat,
  onPickWorkspace,
  onClose,
  onUndoComplete,
  onRulesMutated,
  onPreviewUrlChange,
  onConflictsResolved,
}) => {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<'code' | 'diff' | 'preview' | 'tools'>(
    requestedTab || 'code',
  );
  const [toolsTab, setToolsTab] = useState<WorkbenchTabId>(requestedToolsTab || 'ports');
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0);
  const [rulesInfo, setRulesInfo] = useState<{ exists: boolean; path: string; bytes: number } | null>(
    null,
  );
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState('');
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [selStart, setSelStart] = useState<number | null>(null);
  const [selEnd, setSelEnd] = useState<number | null>(null);
  const [showNewFile, setShowNewFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState('');
  const [treeOpen, setTreeOpen] = useState(true);
  const [wordWrap, setWordWrap] = useState(false);
  const [copiedFile, setCopiedFile] = useState(false);

  // Ctrl+K Inline AI Diff & F11 Floating Diff Bar state
  const [inlineBarOpen, setInlineBarOpen] = useState(false);
  const [inlineInstruction, setInlineInstruction] = useState('');
  const [inlineBusy, setInlineBusy] = useState(false);
  const [inlineError, setInlineError] = useState('');
  const [inlinePatch, setInlinePatch] = useState<InlineAiPatchResult | null>(null);
  const [activeHunkIndex, setActiveHunkIndex] = useState(0);
  const [runDiffItems, setRunDiffItems] = useState<RunFileDiffItem[]>([]);
  const [dismissedDiffKeys, setDismissedDiffKeys] = useState<Record<string, boolean>>(() =>
    loadAcceptedDiffKeys(),
  );
  const [autoDiffBusy, setAutoDiffBusy] = useState(false);
  const inlineInputRef = useRef<HTMLInputElement | null>(null);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const openInlineEditRef = useRef<() => void>(() => {});
  const codeViewerRef = useRef<HTMLDivElement | null>(null);

  // Safety & Hallucination Guard state
  const [pendingRiskConfirm, setPendingRiskConfirm] = useState<{
    source: 'manual_save' | 'inline_ai';
    risks: SafetyRiskItem[];
    nextContent: string;
  } | null>(null);

  // Live App Preview state
  const [previewStatus, setPreviewStatus] = useState<PreviewStatus>({
    active: false,
    url: '',
    logs: [],
  });
  const [previewUrlInput, setPreviewUrlInput] = useState('');
  const [previewCmdInput, setPreviewCmdInput] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewIframeKey, setPreviewIframeKey] = useState(0);
  const [previewFeedbackOpen, setPreviewFeedbackOpen] = useState(false);
  const [previewFeedbackText, setPreviewFeedbackText] = useState('');
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);

  // Quick Terminal Runner state
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalCmdInput, setTerminalCmdInput] = useState('npm test');
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [terminalResult, setTerminalResult] = useState<TerminalExecResult | null>(null);
  const [terminalError, setTerminalError] = useState('');

  const activeChanged = activeFilePath ? changedFiles[activeFilePath] : undefined;
  const changedPaths = useMemo(() => Object.keys(changedFiles), [changedFiles]);
  const lang = useMemo(() => detectLang(activeFilePath), [activeFilePath]);
  const isSensitiveFile = useMemo(
    () => /(?:^|[\\/])\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$/i.test(activeFilePath || ''),
    [activeFilePath],
  );
  const knownWorkspacePaths = useMemo(() => collectWorkspacePaths(tree), [tree]);

  const diffLookupRunId = useMemo(
    () =>
      activeRunId && (!conversationId || activeRunId === latestRunId)
        ? activeRunId
        : latestRunId || (!conversationId ? activeRunId || null : null),
    [activeRunId, conversationId, latestRunId],
  );

  useEffect(() => {
    if (typeof client.getRunDiffs !== 'function') {
      setRunDiffItems([]);
      return;
    }
    let cancelled = false;
    (async () => {
      let items: RunFileDiffItem[] = [];
      if (diffLookupRunId) {
        try {
          const res = await client.getRunDiffs(diffLookupRunId);
          if (Array.isArray(res?.diffs)) items = res.diffs;
        } catch {}
      }
      if (items.length === 0 && conversationId && typeof client.getConversationDiffs === 'function') {
        try {
          const res = await client.getConversationDiffs(conversationId);
          if (Array.isArray(res?.diffs)) items = res.diffs;
        } catch {}
      }
      if (items.length === 0 && workspaceRoot && typeof client.getWorkspaceDiffs === 'function') {
        try {
          const res = await client.getWorkspaceDiffs(workspaceRoot);
          if (Array.isArray(res?.diffs)) items = res.diffs;
        } catch {}
      }
      if (!cancelled) {
        setRunDiffItems(items);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, diffLookupRunId, conversationId, workspaceRoot, codeRefreshNonce, localRefreshNonce, activeFilePath]);

  useEffect(() => {
    if (!activeFilePath && viewMode === 'code') {
      const firstActive = runDiffItems.find((d) => !d.reverted)?.path || changedPaths[0];
      if (firstActive) {
        onSelectFile(firstActive);
      }
    }
  }, [activeFilePath, viewMode, runDiffItems, changedPaths, onSelectFile]);

  const activeRunDiffItem = useMemo(() => {
    if (!activeFilePath) return null;
    const norm = activeFilePath.replace(/\\/g, '/');
    return (
      runDiffItems.find(
        (d) => !d.reverted && (d.path === activeFilePath || d.path.replace(/\\/g, '/') === norm),
      ) || null
    );
  }, [runDiffItems, activeFilePath]);

  const rawAutoDiff = useMemo(
    () => activeRunDiffItem?.unified_diff || activeChanged?.unifiedDiff || '',
    [activeRunDiffItem, activeChanged],
  );

  const autoDiffKey = useMemo(
    () =>
      buildPersistentDiffKey(
        workspaceRoot,
        activeRunDiffItem?.run_id || diffLookupRunId,
        activeFilePath,
        rawAutoDiff,
      ),
    [workspaceRoot, activeRunDiffItem, diffLookupRunId, activeFilePath, rawAutoDiff],
  );

  const allUnacceptedDiffKeys = useMemo(() => {
    const keys: string[] = [];
    for (const item of runDiffItems) {
      if (item.reverted || !item.unified_diff) continue;
      const k = buildPersistentDiffKey(
        workspaceRoot,
        item.run_id || diffLookupRunId,
        item.path,
        item.unified_diff,
      );
      if (!dismissedDiffKeys[k] && !keys.includes(k)) keys.push(k);
    }
    for (const p of changedPaths) {
      const d = changedFiles[p]?.unifiedDiff;
      if (!d) continue;
      const k = buildPersistentDiffKey(workspaceRoot, diffLookupRunId, p, d);
      if (!dismissedDiffKeys[k] && !keys.includes(k)) keys.push(k);
    }
    return keys;
  }, [runDiffItems, changedPaths, changedFiles, workspaceRoot, diffLookupRunId, dismissedDiffKeys]);

  const autoDiffHunks = useMemo(() => {
    return parseFloatingDiffHunks(rawAutoDiff);
  }, [rawAutoDiff]);

  const patchDiffHunks = useMemo(() => {
    if (!inlinePatch?.diff) return [];
    return parseFloatingDiffHunks(inlinePatch.diff);
  }, [inlinePatch]);

  const autoRunDiffVisible = Boolean(
    permissionProfile !== 'full_access' &&
      !inlineBarOpen &&
      activeFilePath &&
      viewMode === 'code' &&
      !editing &&
      autoDiffHunks.length > 0 &&
      !dismissedDiffKeys[autoDiffKey],
  );

  const visibleHunks = inlineBarOpen ? patchDiffHunks : autoRunDiffVisible ? autoDiffHunks : [];
  const safeHunkIndex =
    visibleHunks.length > 0 ? Math.min(Math.max(0, activeHunkIndex), visibleHunks.length - 1) : 0;
  const activeFloatingHunk = visibleHunks.length > 0 ? visibleHunks[safeHunkIndex] : null;

  useEffect(() => {
    setActiveHunkIndex(0);
  }, [activeFilePath, inlinePatch, autoDiffKey]);

  useEffect(() => {
    if (!activeFloatingHunk || !codeViewerRef.current) return;
    const target = codeViewerRef.current.querySelector(
      `[data-line-number="${activeFloatingHunk.startLine}"]`,
    ) as HTMLElement | null;
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [activeFloatingHunk, safeHunkIndex]);

  useEffect(() => {
    if (requestedToolsTab) {
      setToolsTab(requestedToolsTab);
    }
    if (requestedTab) {
      setViewMode(requestedTab);
    }
    if (requestedTab || requestedToolsTab) {
      onTabConsumed?.();
    }
  }, [requestedTab, requestedToolsTab, tabNonce, onTabConsumed]);

  useEffect(() => {
    if (!workspaceRoot) {
      setRulesInfo(null);
      return;
    }
    let cancelled = false;
    client
      .getWorkspaceRules(workspaceRoot)
      .then((res) => {
        if (cancelled) return;
        const bytes = new TextEncoder().encode(res.content || '').length;
        setRulesInfo({
          exists: Boolean(res.exists),
          path: res.path || '.geminibots/rules.md',
          bytes,
        });
      })
      .catch(() => {
        if (!cancelled) setRulesInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceRoot, codeRefreshNonce, localRefreshNonce]);

  useEffect(() => {
    setPreviewStatus({ active: false, url: '', logs: [] });
    setPreviewUrlInput('');
    setPreviewError('');
  }, [workspaceRoot]);

  useEffect(() => {
    setEditing(false);
    setSelStart(null);
    setSelEnd(null);
    setStatusMsg('');
    setErrMsg('');
    setInlinePatch(null);
    setInlineError('');
    setPendingRiskConfirm(null);
    if (!workspaceRoot || !activeFilePath) {
      setLoading(false);
      setContent('');
      setDraft('');
      return;
    }
    if (activeChanged?.content !== undefined) {
      setContent(activeChanged.content);
      setDraft(activeChanged.content);
    }
    let cancelled = false;
    setLoading(true);
    client
      .req<{ content: string; total_lines: number; size_bytes: number }>('/api/workspaces/file/read', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: workspaceRoot, path: activeFilePath }),
      })
      .then((res) => {
        if (cancelled) return;
        setContent(res.content);
        setDraft(res.content);
        setErrMsg('');
      })
      .catch((e: any) => {
        if (cancelled) return;
        const msg = String(e?.message || '');
        if (/not found|does not exist|ENOENT/i.test(msg)) {
          setErrMsg('');
        } else {
          setErrMsg(msg);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceRoot, activeFilePath, activeChanged?.content, codeRefreshNonce, localRefreshNonce]);

  // Poll preview status when preview tab is open or preview is active
  useEffect(() => {
    if (viewMode !== 'preview' && !previewStatus.active) return;
    let active = true;
    const fetchStatus = async () => {
      try {
        const st = await client.getPreviewStatus(workspaceRoot || undefined);
        if (!active) return;
        setPreviewStatus(st);
        if (st.url) {
          setPreviewUrlInput((prev) => (prev ? prev : st.url || ''));
        }
      } catch {}
    };
    void fetchStatus();
    const timer = previewStatus.active ? window.setInterval(fetchStatus, 2500) : undefined;
    return () => {
      active = false;
      if (timer) window.clearInterval(timer);
    };
  }, [client, viewMode, previewStatus.active, workspaceRoot]);

  useEffect(() => {
    if (inlineBarOpen) {
      window.setTimeout(() => inlineInputRef.current?.focus(), 20);
    }
  }, [inlineBarOpen]);

  const lines = useMemo(() => (editing ? draft : content).split(/\r?\n/), [editing, draft, content]);
  const effectiveLineCount = useMemo(
    () => (lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length),
    [lines],
  );

  const markDiffKeysAccepted = (keys: string[]) => {
    const clean = keys.filter(Boolean);
    if (clean.length === 0) return;
    setDismissedDiffKeys((prev) => {
      const next = { ...prev };
      for (const k of clean) next[k] = true;
      persistAcceptedDiffKeys(next);
      return next;
    });
  };

  const performWriteToDisk = async (targetContent: string, msg: string) => {
    if (!workspaceRoot || !activeFilePath) return;
    setSaving(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      await client.req('/api/workspaces/file/write', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: workspaceRoot,
          path: activeFilePath,
          content: targetContent,
        }),
      });
      setContent(targetContent);
      setDraft(targetContent);
      setEditing(false);
      setInlineBarOpen(false);
      setInlinePatch(null);
      setPendingRiskConfirm(null);
      if (activeFilePath) {
        markDiffKeysAccepted([autoDiffKey]);
      }
      setStatusMsg(msg);
      await onRefreshTree();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (!workspaceRoot || !activeFilePath) return;
    const risks = scanContentForRisks(draft, {
      activeFilePath,
      knownWorkspacePaths,
      checkWorkspaceImports: true,
    });
    if (risks.length > 0) {
      setPendingRiskConfirm({ source: 'manual_save', risks, nextContent: draft });
      return;
    }
    await performWriteToDisk(draft, 'File saved to disk.');
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanPath = newFilePath.trim().replace(/^[/\\]+/, '');
    if (!workspaceRoot || !cleanPath) return;
    setSaving(true);
    try {
      await client.req('/api/workspaces/file/write', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: workspaceRoot,
          path: cleanPath,
          content: '',
        }),
      });
      setShowNewFile(false);
      setNewFilePath('');
      await onRefreshTree();
      onSelectFile(cleanPath);
      setEditing(true);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleLineClick = (ln: number, shift: boolean) => {
    if (shift && selStart !== null) {
      const a = Math.min(selStart, ln);
      const b = Math.max(selStart, ln);
      setSelStart(a);
      setSelEnd(b);
    } else {
      setSelStart(ln);
      setSelEnd(ln);
    }
  };

  const openInlineEditBar = () => {
    if (!activeFilePath) return;
    if (editing && editorTextareaRef.current) {
      const ta = editorTextareaRef.current;
      const textVal = ta.value || '';
      const startOff = ta.selectionStart ?? 0;
      const endOff = ta.selectionEnd ?? startOff;
      const sLn = textVal.slice(0, startOff).split(/\r?\n/).length;
      const eLn = Math.max(sLn, textVal.slice(0, endOff).split(/\r?\n/).length);
      setSelStart(sLn);
      setSelEnd(eLn);
    }
    setViewMode('code');
    setInlineBarOpen(true);
    setInlineError('');
    setPendingRiskConfirm(null);
    window.setTimeout(() => inlineInputRef.current?.focus(), 20);
  };
  openInlineEditRef.current = openInlineEditBar;

  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (workspaceRoot && activeFilePath) {
          e.preventDefault();
          openInlineEditRef.current();
        }
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [workspaceRoot, activeFilePath]);

  const handleSubmitInlineAi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceRoot || !activeFilePath || !inlineInstruction.trim()) return;
    const sLine = selStart ?? 1;
    const eLine = selEnd ?? Math.min(Math.max(effectiveLineCount, 1), sLine + 30);
    setInlineBusy(true);
    setInlineError('');
    setInlinePatch(null);
    setPendingRiskConfirm(null);
    try {
      const res = await client.inlineAiPatch({
        workspace_root: workspaceRoot,
        path: activeFilePath,
        start_line: sLine,
        end_line: eLine,
        instruction: inlineInstruction.trim(),
        current_content: editing ? draft : content,
        model_id: selectedModelId,
        provider_id: selectedProviderId,
      });
      setInlinePatch(res);
    } catch (err: any) {
      setInlineError(err?.message || 'Inline AI edit failed');
    } finally {
      setInlineBusy(false);
    }
  };

  const handleAcceptInlinePatch = async () => {
    if (!inlinePatch) return;
    const nextContent =
      inlinePatch.updated_content ??
      (() => {
        const arr = (editing ? draft : content).split(/\r?\n/);
        const s = Math.max(1, selStart ?? 1);
        const e = Math.max(s, selEnd ?? Math.min(Math.max(arr.length, 1), s + 30));
        arr.splice(s - 1, e - s + 1, ...(inlinePatch.replacement_snippet || '').split(/\r?\n/));
        return arr.join('\n');
      })();
    const risks = scanContentForRisks(nextContent, {
      activeFilePath,
      knownWorkspacePaths,
      checkWorkspaceImports: true,
    });
    if (risks.length > 0) {
      setPendingRiskConfirm({ source: 'inline_ai', risks, nextContent });
      return;
    }
    await performWriteToDisk(nextContent, 'Inline AI edit applied and saved.');
  };

  const handleRejectInlinePatch = () => {
    setInlinePatch(null);
    setInlineError('');
    setPendingRiskConfirm(null);
    setInlineBarOpen(false);
    if (activeFilePath) {
      markDiffKeysAccepted([autoDiffKey]);
    }
  };

  const handleDismissAutoDiff = () => {
    markDiffKeysAccepted([autoDiffKey]);
    setStatusMsg(`Accepted changes in ${activeFilePath}.`);
  };

  const handleAcceptAllAutoDiffs = () => {
    markDiffKeysAccepted([autoDiffKey, ...allUnacceptedDiffKeys]);
    setStatusMsg('Accepted all workspace diffs.');
  };

  const handleRevertAutoDiff = async () => {
    if (!activeFilePath) return;
    if (!activeRunDiffItem?.run_id || typeof client.undoRunChanges !== 'function') {
      markDiffKeysAccepted([autoDiffKey]);
      return;
    }
    setAutoDiffBusy(true);
    setErrMsg('');
    try {
      const res = await client.undoRunChanges(activeRunDiffItem.run_id, activeFilePath);
      markDiffKeysAccepted([autoDiffKey]);
      setLocalRefreshNonce((n) => n + 1);
      await onRefreshTree();
      onUndoComplete?.(res);
      setStatusMsg(`Reverted bot changes in ${activeFilePath}.`);
    } catch (err: any) {
      setErrMsg(err?.message || `Failed to revert ${activeFilePath}`);
    } finally {
      setAutoDiffBusy(false);
    }
  };

  const handleStartPreview = async () => {
    if (!workspaceRoot) return;
    setPreviewBusy(true);
    setPreviewError('');
    try {
      const res = await client.startPreview({
        workspace_root: workspaceRoot,
        command: previewCmdInput.trim() || undefined,
      });
      setPreviewStatus(res);
      if (res.url) {
        setPreviewUrlInput(res.url);
        setPreviewIframeKey((k) => k + 1);
      }
    } catch (err: any) {
      setPreviewError(err?.message || 'Could not start live preview');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleStopPreview = async () => {
    setPreviewBusy(true);
    setPreviewError('');
    try {
      const res = await client.stopPreview({ id: previewStatus.id || undefined });
      setPreviewStatus(res);
    } catch (err: any) {
      setPreviewError(err?.message || 'Could not stop live preview');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleRunQuickTerminal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceRoot || !terminalCmdInput.trim()) return;
    const tokens = terminalCmdInput.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    if (tokens.length === 0) return;
    const cleanTokens = tokens.map((t) => t.replace(/^['"]|['"]$/g, ''));
    const rawExe = cleanTokens[0];
    const isWin =
      typeof navigator !== 'undefined' &&
      /win/i.test(navigator.platform || navigator.userAgent || '');
    const executable =
      isWin && ['npm', 'npx', 'pnpm', 'yarn'].includes(rawExe.toLowerCase())
        ? `${rawExe}.cmd`
        : rawExe;
    const args = cleanTokens.slice(1);
    setTerminalBusy(true);
    setTerminalError('');
    try {
      const res = await client.runTerminal({
        workspace_root: workspaceRoot,
        executable,
        args,
      });
      setTerminalResult(res.result);
    } catch (err: any) {
      setTerminalError(err?.message || 'Command execution failed');
    } finally {
      setTerminalBusy(false);
    }
  };

  const handleCopyFile = async () => {
    const textToCopy = editing ? draft : content;
    if (!textToCopy) return;
    try {
      await navigator.clipboard?.writeText(textToCopy);
      setCopiedFile(true);
      window.setTimeout(() => setCopiedFile(false), 1600);
    } catch {}
  };

  const activeBotCursors = useMemo(
    () =>
      (agentCursors || []).filter(
        (c) => c && c.action !== 'idle' && Boolean(c.path),
      ),
    [agentCursors],
  );

  const cursorsOnActiveFile = useMemo(() => {
    if (!activeFilePath) return [];
    const normActive = activeFilePath.replace(/\\/g, '/').toLowerCase();
    return activeBotCursors.filter(
      (c) => c.path.replace(/\\/g, '/').toLowerCase() === normActive,
    );
  }, [activeBotCursors, activeFilePath]);

  const [cursorAnimLineByBot, setCursorAnimLineByBot] = useState<Record<string, number>>({});
  const [cursorCoordsByBot, setCursorCoordsByBot] = useState<
    Record<string, { top: number; left: number; line: number }>
  >({});

  // Real-time line-by-line & character-by-character typewriter state (for both live LLM tool streaming and fast commits)
  const [streamRevealLen, setStreamRevealLen] = useState<number>(0);
  const [writeReveal, setWriteReveal] = useState<{
    path: string;
    targetLines: string[];
    baseLines: string[];
    firstDiffLine: number;
    lastDiffLine: number;
    revealLine: number;
    revealCol: number;
    botId: string;
    botName: string;
    color: string;
  } | null>(null);
  const animatedKeysRef = useRef<Set<string>>(new Set());
  const prevDiskContentByPathRef = useRef<Record<string, string>>({});
  const lastLiveStreamedRef = useRef<{ path: string; text: string } | null>(null);

  const liveStreamCursor = useMemo(
    () =>
      cursorsOnActiveFile.find(
        (c) => (c.action === 'writing' || c.action === 'editing') && typeof c.liveContent === 'string',
      ) || null,
    [cursorsOnActiveFile],
  );

  // Smooth progressive character advancement while LLM streams write_file / apply_patch
  useEffect(() => {
    if (!liveStreamCursor || typeof liveStreamCursor.liveContent !== 'string') {
      setStreamRevealLen(0);
      return;
    }
    const normP = liveStreamCursor.path.replace(/\\/g, '/').toLowerCase();
    const targetText = liveStreamCursor.liveContent;
    lastLiveStreamedRef.current = { path: normP, text: targetText };

    const timer = window.setInterval(() => {
      setStreamRevealLen((prev) => {
        if (prev >= targetText.length) return prev;
        const gap = targetText.length - prev;
        const step = Math.max(3, Math.ceil(gap / 6));
        return Math.min(targetText.length, prev + step);
      });
    }, 18);
    return () => window.clearInterval(timer);
  }, [liveStreamCursor?.path, liveStreamCursor?.liveContent]);

  // Progressive line-by-line reveal when a file commit updates activeChanged.content during/right after a run
  useEffect(() => {
    if (editing || !activeFilePath) {
      setWriteReveal(null);
      return;
    }
    if (liveStreamCursor) {
      // Streaming preview is already animating line-by-line live
      return;
    }
    const targetText = activeChanged?.content ?? '';
    if (!targetText || activeChanged?.content === undefined || targetText.length > 60_000) {
      return;
    }
    const normPath = activeFilePath.replace(/\\/g, '/').toLowerCase();
    const animKey = `${normPath}::${targetText.length}::${targetText.slice(0, 80)}::${targetText.slice(-80)}`;
    if (animatedKeysRef.current.has(animKey)) {
      prevDiskContentByPathRef.current[normPath] = targetText;
      return;
    }
    const isRecentChange =
      typeof activeChanged.changedAtMs === 'number' &&
      Date.now() - activeChanged.changedAtMs <= 18_000;
    const hasRecentCursorOrRun =
      Boolean(activeRunId) ||
      isRecentChange ||
      cursorsOnActiveFile.some((c) => c.action === 'writing' || c.action === 'editing');
    if (!hasRecentCursorOrRun && prevDiskContentByPathRef.current[normPath] === undefined) {
      // Historical changed file opened much later when no run/cursor is active
      animatedKeysRef.current.add(animKey);
      prevDiskContentByPathRef.current[normPath] = targetText;
      return;
    }

    const streamedBefore =
      lastLiveStreamedRef.current?.path === normPath ? lastLiveStreamedRef.current.text : '';
    const beforeRaw =
      streamedBefore && targetText.startsWith(streamedBefore.slice(0, Math.min(64, streamedBefore.length)))
        ? streamedBefore
        : activeChanged.beforeContent ?? prevDiskContentByPathRef.current[normPath] ?? '';

    animatedKeysRef.current.add(animKey);
    prevDiskContentByPathRef.current[normPath] = targetText;
    if (streamedBefore.length > 0 && streamedBefore.length >= targetText.length * 0.85) {
      return;
    }

    const baseLines = beforeRaw ? beforeRaw.split(/\r?\n/) : [];
    const targetLines = targetText.split(/\r?\n/);
    let firstDiff = 1;
    const minLen = Math.min(baseLines.length, targetLines.length);
    while (firstDiff <= minLen && baseLines[firstDiff - 1] === targetLines[firstDiff - 1]) {
      firstDiff += 1;
    }
    if (firstDiff > targetLines.length) {
      return;
    }
    let lastDiff = targetLines.length;
    if (baseLines.length > 0 && targetLines.length >= baseLines.length) {
      let bEnd = baseLines.length - 1;
      let tEnd = targetLines.length - 1;
      while (bEnd >= firstDiff - 1 && tEnd >= firstDiff - 1 && baseLines[bEnd] === targetLines[tEnd]) {
        bEnd -= 1;
        tEnd -= 1;
      }
      lastDiff = Math.max(firstDiff, tEnd + 1);
    }

    const ownerCursor = cursorsOnActiveFile[0] || activeBotCursors[0];
    setWriteReveal({
      path: normPath,
      targetLines,
      baseLines,
      firstDiffLine: firstDiff,
      lastDiffLine: lastDiff,
      revealLine: firstDiff,
      revealCol: 0,
      botId: ownerCursor?.botId || 'agent',
      botName: ownerCursor?.botName || 'Bot',
      color: ownerCursor?.color || '#3b82f6',
    });
  }, [
    activeFilePath,
    activeChanged?.content,
    activeChanged?.beforeContent,
    activeRunId,
    cursorsOnActiveFile,
    activeBotCursors,
    editing,
    liveStreamCursor,
  ]);

  useEffect(() => {
    if (!writeReveal) return;
    let totalChangedChars = 0;
    for (let ln = writeReveal.firstDiffLine; ln <= writeReveal.lastDiffLine; ln++) {
      totalChangedChars += (writeReveal.targetLines[ln - 1] || '').length + 1;
    }
    const charsPerTick = Math.max(3, Math.ceil(totalChangedChars / 75));
    const timer = window.setInterval(() => {
      setWriteReveal((prev) => {
        if (!prev) return null;
        let ln = prev.revealLine;
        let col = prev.revealCol + charsPerTick;
        while (ln <= prev.lastDiffLine) {
          const lineLen = (prev.targetLines[ln - 1] || '').length;
          if (col <= lineLen) {
            return { ...prev, revealLine: ln, revealCol: col };
          }
          col -= lineLen + 1;
          ln += 1;
        }
        return null;
      });
    }, 20);
    return () => window.clearInterval(timer);
  }, [writeReveal !== null, writeReveal?.path, writeReveal?.firstDiffLine, writeReveal?.lastDiffLine]);

  const activeWriteOverlay = useMemo(() => {
    if (editing || !activeFilePath) return null;
    const normActive = activeFilePath.replace(/\\/g, '/').toLowerCase();
    if (liveStreamCursor && typeof liveStreamCursor.liveContent === 'string') {
      const sliced = liveStreamCursor.liveContent.slice(
        0,
        Math.max(1, Math.min(liveStreamCursor.liveContent.length, streamRevealLen || liveStreamCursor.liveContent.length)),
      );
      const streamLines = sliced.split(/\r?\n/);
      const activeLn = Math.max(1, streamLines.length);
      return {
        lines: streamLines,
        activeLine: activeLn,
        totalLines: Math.max(activeLn, liveStreamCursor.totalLines || activeLn),
        botId: liveStreamCursor.botId,
        botName: liveStreamCursor.botName,
        color: liveStreamCursor.color,
        action: liveStreamCursor.action,
        isStreaming: true,
      };
    }
    if (writeReveal && writeReveal.path === normActive) {
      const idx = Math.max(0, writeReveal.revealLine - 1);
      const head = writeReveal.targetLines.slice(0, idx);
      const typingLine = (writeReveal.targetLines[idx] || '').slice(0, writeReveal.revealCol);
      const isAppendingOrNew = writeReveal.lastDiffLine >= writeReveal.targetLines.length;
      const tail = isAppendingOrNew ? [] : writeReveal.targetLines.slice(writeReveal.lastDiffLine);
      const combined = [...head, typingLine, ...tail];
      return {
        lines: combined,
        activeLine: writeReveal.revealLine,
        totalLines: writeReveal.targetLines.length,
        botId: writeReveal.botId,
        botName: writeReveal.botName,
        color: writeReveal.color,
        action: writeReveal.baseLines.length === 0 ? 'writing' : 'editing',
        isStreaming: true,
      };
    }
    return null;
  }, [editing, activeFilePath, liveStreamCursor, streamRevealLen, writeReveal]);

  const effectiveDisplayCursors = useMemo(() => {
    if (cursorsOnActiveFile.length > 0) {
      return cursorsOnActiveFile.map((cur) =>
        activeWriteOverlay && cur.botId === activeWriteOverlay.botId
          ? {
              ...cur,
              action: activeWriteOverlay.action,
              activeLine: activeWriteOverlay.activeLine,
              totalLines: activeWriteOverlay.totalLines,
            }
          : cur,
      );
    }
    if (activeWriteOverlay && activeFilePath) {
      return [
        {
          botId: activeWriteOverlay.botId,
          botName: activeWriteOverlay.botName,
          action: activeWriteOverlay.action,
          path: activeFilePath,
          startLine: 1,
          endLine: activeWriteOverlay.totalLines,
          activeLine: activeWriteOverlay.activeLine,
          totalLines: activeWriteOverlay.totalLines,
          color: activeWriteOverlay.color,
          updatedAtMs: Date.now(),
        },
      ];
    }
    return [];
  }, [cursorsOnActiveFile, activeWriteOverlay, activeFilePath]);

  useEffect(() => {
    if (effectiveDisplayCursors.length === 0) {
      setCursorAnimLineByBot({});
      setCursorCoordsByBot({});
      return;
    }
    if (activeWriteOverlay) {
      setCursorAnimLineByBot({ [activeWriteOverlay.botId]: activeWriteOverlay.activeLine });
      return;
    }
    setCursorAnimLineByBot((prev) => {
      const next: Record<string, number> = {};
      for (const cur of effectiveDisplayCursors) {
        const s = Math.max(1, cur.startLine || 1);
        const e = Math.max(s, cur.endLine || s);
        const existing = prev[cur.botId];
        if (existing !== undefined && existing >= s && existing <= e) {
          next[cur.botId] = existing;
        } else {
          next[cur.botId] = s;
        }
      }
      return next;
    });

    const timer = window.setInterval(() => {
      setCursorAnimLineByBot((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const cur of effectiveDisplayCursors) {
          const s = Math.max(1, cur.startLine || 1);
          const e = Math.max(s, cur.endLine || s);
          const target = cur.activeLine && cur.activeLine >= s && cur.activeLine <= e ? cur.activeLine : e;
          const current = prev[cur.botId] ?? s;
          if (current < target) {
            next[cur.botId] = Math.min(target, current + Math.max(1, Math.ceil((target - s) / 14)));
            changed = true;
          } else if (current > target) {
            next[cur.botId] = Math.max(target, current - 1);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 95);

    return () => window.clearInterval(timer);
  }, [effectiveDisplayCursors, activeWriteOverlay]);

  useEffect(() => {
    const container = codeViewerRef.current;
    if (!container || effectiveDisplayCursors.length === 0) {
      setCursorCoordsByBot({});
      return;
    }
    const nextCoords: Record<string, { top: number; left: number; line: number }> = {};
    for (const cur of effectiveDisplayCursors) {
      const targetLine = Math.max(
        1,
        activeWriteOverlay?.activeLine ?? cursorAnimLineByBot[cur.botId] ?? cur.activeLine ?? cur.startLine ?? 1,
      );
      const rowEl = container.querySelector(
        `[data-line-number="${targetLine}"]`,
      ) as HTMLElement | null;
      if (rowEl) {
        const textEl = rowEl.querySelector('.code-line-text') as HTMLElement | null;
        const rowTop = rowEl.offsetTop;
        const rowHeight = rowEl.offsetHeight || 19;
        const maxLeft = Math.max(72, (container.clientWidth || 360) - 90);
        const textRight = textEl
          ? textEl.offsetLeft + textEl.offsetWidth
          : 92;
        const left = Math.min(maxLeft, Math.max(58, textRight + 6));
        nextCoords[cur.botId] = {
          top: rowTop + Math.max(2, rowHeight * 0.25),
          left,
          line: targetLine,
        };
        if (activeWriteOverlay) {
          const viewBottom = container.scrollTop + container.clientHeight - 48;
          const viewTop = container.scrollTop + 24;
          if (rowTop > viewBottom || rowTop < viewTop) {
            container.scrollTop = Math.max(0, rowTop - container.clientHeight * 0.6);
          }
        }
      }
    }
    setCursorCoordsByBot(nextCoords);
  }, [effectiveDisplayCursors, cursorAnimLineByBot, activeWriteOverlay, content, activeFilePath, wordWrap]);

  const sendRangeToAi = () => {
    if (!activeFilePath) return;
    const s = selStart ?? 1;
    const e = selEnd ?? Math.min(lines.length, s + 25);
    const snippet = lines.slice(Math.max(0, s - 1), e).join('\n');
    onSendSnippetToChat(
      `Update \`${activeFilePath}\` (lines ${s}-${e}):\n\`\`\`\n${snippet}\n\`\`\`\n`,
    );
  };

  const activeSafePreviewUrl = sanitizePreviewUrl(previewUrlInput || previewStatus.url);

  useEffect(() => {
    onPreviewUrlChange?.(activeSafePreviewUrl || null);
  }, [activeSafePreviewUrl, onPreviewUrlChange]);

  const attachPreviewPickerListener = () => {
    if (!previewFeedbackOpen) return;
    try {
      const doc = previewIframeRef.current?.contentDocument;
      if (!doc) return;
      const handler = (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
        const el = ev.target as HTMLElement | null;
        if (!el) return;
        const tag = el.tagName.toLowerCase();
        const idPart = el.id ? `#${el.id}` : '';
        const clsPart =
          typeof el.className === 'string' && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
            : '';
        const textPart = (el.innerText || '').trim().slice(0, 60);
        setPreviewFeedbackText(
          `Update <${tag}${idPart}${clsPart}>${textPart ? ` ("${textPart}")` : ''}: `,
        );
      };
      doc.addEventListener('click', handler, { once: true, capture: true });
      return () => {
        try {
          doc.removeEventListener('click', handler, { capture: true });
        } catch {}
      };
    } catch {
      // Cross-origin iframe: user types inline feedback directly
      return undefined;
    }
  };

  useEffect(() => {
    if (!previewFeedbackOpen || viewMode !== 'preview') return;
    return attachPreviewPickerListener();
  }, [previewFeedbackOpen, viewMode, previewIframeKey, activeSafePreviewUrl]);

  return (
    <aside
      className="code-panel-drawer"
      data-testid="workspace-code-panel"
      aria-label="Code and Files Panel"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
          if (workspaceRoot && activeFilePath) {
            e.preventDefault();
            openInlineEditBar();
          }
        }
      }}
    >
      <div className="code-panel-header">
        <div className="code-panel-header-left">
          {workspaceRoot && (viewMode === 'code' || viewMode === 'diff') && (
            <button
              type="button"
              className={`icon-btn code-explorer-toggle-btn ${treeOpen ? 'active' : ''}`}
              data-testid="code-explorer-toggle-btn"
              title={treeOpen ? 'Hide file explorer' : 'Show file explorer'}
              aria-label={treeOpen ? 'Hide file explorer' : 'Show file explorer'}
              onClick={() => setTreeOpen((prev) => !prev)}
            >
              <PanelLeft size={14} />
            </button>
          )}
          <div className="tab-bar code-panel-tabs" role="tablist" aria-label="Workspace panel tabs">
            {workspaceRoot && (
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'code'}
                className={`tab-btn ${viewMode === 'code' ? 'active' : ''}`}
                data-testid="code-tab-code"
                onClick={() => setViewMode('code')}
              >
                {t('code.tabCode')}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'diff'}
              className={`tab-btn ${viewMode === 'diff' ? 'active' : ''}`}
              data-testid="code-tab-diff"
              onClick={() => setViewMode('diff')}
            >
              <GitCompareArrows size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
              {t('code.tabDiff')}
              {changedPaths.length > 0 && (
                <span className="badge ok num-tabular" style={{ marginLeft: 4, padding: '0 5px', fontSize: 10 }}>
                  {changedPaths.length}
                </span>
              )}
            </button>
            {workspaceRoot && (
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'preview'}
                className={`tab-btn ${viewMode === 'preview' ? 'active' : ''}`}
                data-testid="code-tab-preview"
                onClick={() => setViewMode('preview')}
              >
                <Globe size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                {t('code.tabPreview')}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'tools'}
              className={`tab-btn ${viewMode === 'tools' ? 'active' : ''}`}
              data-testid="code-tab-tools"
              onClick={() => setViewMode('tools')}
            >
              <Wrench size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
              {t('code.tabTools')}
            </button>
          </div>
        </div>

        <div className="code-panel-header-actions">
          {workspaceRoot && (
            <button
              type="button"
              data-testid="code-rules-shortcut-btn"
              className={`pill-btn ${viewMode === 'tools' && toolsTab === 'rules_docs' ? 'primary' : ''}`}
              style={{ minHeight: 26, padding: '0 8px', fontSize: 11.5 }}
              title={
                rulesInfo?.exists
                  ? `Active workspace rules: ${rulesInfo.path} (${rulesInfo.bytes} bytes)`
                  : 'Create or edit .geminibots/rules.md workspace instructions'
              }
              onClick={() => {
                setViewMode('tools');
                setToolsTab('rules_docs');
              }}
            >
              <BookOpen size={12} />
              <span>rules.md</span>
              {rulesInfo?.exists && (
                <span className="badge ok num-tabular" style={{ padding: '0 4px', fontSize: 10 }}>
                  {rulesInfo.bytes}B
                </span>
              )}
            </button>
          )}

          {workspaceRoot && (
            <button
              type="button"
              className={`icon-btn ${terminalOpen ? 'active' : ''}`}
              style={{ width: 26, height: 26 }}
              data-testid="code-terminal-toggle-btn"
              title="Toggle Quick Terminal / Tests"
              aria-label="Toggle Quick Terminal"
              onClick={() => setTerminalOpen(!terminalOpen)}
            >
              <Terminal size={13} />
            </button>
          )}

          <button
            type="button"
            className="icon-btn"
            style={{ width: 26, height: 26 }}
            aria-label="Close code panel"
            title="Close Code Panel"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {changedPaths.length > 0 && (viewMode === 'code' || viewMode === 'diff') && (
        <div className="changed-file-tabs">
          {changedPaths.map((p) => {
            const info = changedFiles[p];
            const base = p.split('/').pop() || p;
            return (
              <button
                key={p}
                type="button"
                className={`changed-file-chip ${p === activeFilePath ? 'active' : ''}`}
                onClick={() => {
                  onSelectFile(p);
                  if (info?.unifiedDiff) setViewMode('diff');
                }}
              >
                <span>{base}</span>
                {(info?.addedLines || info?.removedLines) ? (
                  <span className="num-tabular" style={{ fontSize: 11, color: 'var(--ok)' }}>
                    +{info.addedLines ?? 0}/-{info.removedLines ?? 0}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {showNewFile && workspaceRoot && (
        <form onSubmit={handleCreateFile} style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', display: 'flex', gap: 6 }}>
          <input
            className="studio-input"
            value={newFilePath}
            onChange={(e) => setNewFilePath(e.target.value)}
            placeholder="New file path (e.g. src/helper.ts)"
          />
          <button type="submit" className="pill-btn primary" style={{ minHeight: 30 }} disabled={!newFilePath.trim()}>
            Create
          </button>
        </form>
      )}

      {viewMode === 'tools' ? (
        <div className="workbench-tools-host">
          <WorkbenchToolsDrawer
            client={client}
            workspaceRoot={workspaceRoot}
            open={true}
            embedded={true}
            activeTab={toolsTab}
            onTabChange={setToolsTab}
            onClose={() => setViewMode('code')}
            onSendPrompt={onSendSnippetToChat}
            onWorkspaceMutated={() => {
              setLocalRefreshNonce((n) => n + 1);
              if (workspaceRoot) void onRefreshTree();
              onRulesMutated?.();
            }}
          />
        </div>
      ) : viewMode === 'diff' ? (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 10 }}>
          <VisualDiffPanel
            client={client}
            workspaceRoot={workspaceRoot}
            runId={
              activeRunId && (!conversationId || activeRunId === latestRunId)
                ? activeRunId
                : latestRunId || (!conversationId ? activeRunId || undefined : undefined)
            }
            conversationId={conversationId || undefined}
            refreshNonce={(codeRefreshNonce || 0) + localRefreshNonce}
            onSelectFile={(p) => {
              onSelectFile(p);
              setViewMode('code');
            }}
            onConflictsResolved={() => {
              setLocalRefreshNonce((n) => n + 1);
              if (workspaceRoot) void onRefreshTree();
              onConflictsResolved?.();
            }}
            onUndoComplete={(res) => {
              setLocalRefreshNonce((n) => n + 1);
              if (workspaceRoot) void onRefreshTree();
              onUndoComplete?.(res);
            }}
          />
        </div>
      ) : !workspaceRoot ? (
        <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
          <div style={{ display: 'grid', gap: 10, justifyItems: 'center' }}>
            <FolderOpen size={28} color="var(--text-muted)" />
            <div>Select a project folder to inspect live edits, line selections, diffs, and live app preview.</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              <button type="button" className="pill-btn primary" onClick={onPickWorkspace}>
                Select Project Folder
              </button>
              <button type="button" className="pill-btn" onClick={() => setViewMode('tools')}>
                <Wrench size={13} /> Open Workbench Tools
              </button>
            </div>
          </div>
        </div>
      ) : viewMode === 'preview' ? (
        <div className="preview-canvas-pane" data-testid="live-preview-pane">
          <div className="preview-toolbar">
            {!previewStatus.active ? (
              <button
                type="button"
                className="pill-btn primary"
                data-testid="preview-start-btn"
                disabled={previewBusy}
                onClick={() => void handleStartPreview()}
              >
                <Play size={12} /> {previewBusy ? 'Starting...' : 'Start Dev Preview'}
              </button>
            ) : (
              <button
                type="button"
                className="pill-btn"
                data-testid="preview-stop-btn"
                disabled={previewBusy}
                onClick={() => void handleStopPreview()}
              >
                <Square size={12} /> Stop
              </button>
            )}

            <input
              className="studio-input compact"
              style={{ flex: '0 1 160px', minWidth: 110 }}
              data-testid="preview-command-input"
              value={previewCmdInput}
              onChange={(e) => setPreviewCmdInput(e.target.value)}
              placeholder="Command (optional)"
              aria-label="Preview dev command"
            />

            <input
              className="studio-input compact"
              style={{ flex: 1, minWidth: 160 }}
              data-testid="preview-url-input"
              value={previewUrlInput}
              onChange={(e) => setPreviewUrlInput(e.target.value)}
              placeholder="http://127.0.0.1:5173"
              aria-label="Preview URL"
            />

            <button
              type="button"
              className="pill-btn"
              data-testid="preview-reload-btn"
              disabled={!activeSafePreviewUrl}
              onClick={() => setPreviewIframeKey((k) => k + 1)}
              title="Reload preview"
            >
              <RefreshCw size={12} /> Reload
            </button>

            <button
              type="button"
              className={`pill-btn ${previewFeedbackOpen ? 'primary' : ''}`}
              data-testid="preview-ask-bot-btn"
              onClick={() => setPreviewFeedbackOpen((prev) => !prev)}
            >
              <Crosshair size={12} /> Pick Element / Ask Bot
            </button>
          </div>

          {previewFeedbackOpen && (
            <form
              className="preview-feedback-bar"
              data-testid="preview-feedback-bar"
              onSubmit={(e) => {
                e.preventDefault();
                if (!previewFeedbackText.trim()) return;
                onSendSnippetToChat(
                  `[Live Preview ${activeSafePreviewUrl || 'app'}]: ${previewFeedbackText.trim()}`,
                );
                setPreviewFeedbackText('');
                setPreviewFeedbackOpen(false);
              }}
            >
              <input
                className="studio-input compact"
                style={{ flex: 1 }}
                data-testid="preview-feedback-input"
                value={previewFeedbackText}
                onChange={(e) => setPreviewFeedbackText(e.target.value)}
                placeholder="Click element (same-origin) or describe UI change for bot..."
              />
              <button
                type="submit"
                className="pill-btn primary"
                data-testid="preview-feedback-submit"
                disabled={!previewFeedbackText.trim()}
              >
                <Code2 size={12} /> Ask Bot
              </button>
            </form>
          )}

          {previewError && (
            <div style={{ padding: '6px 12px', color: 'var(--danger)', fontSize: 12 }}>
              {previewError}
            </div>
          )}

          <div className="preview-iframe-wrap">
            {activeSafePreviewUrl ? (
              <iframe
                ref={previewIframeRef}
                key={previewIframeKey}
                src={activeSafePreviewUrl}
                title="Live App Preview"
                className="preview-iframe"
                data-testid="live-preview-iframe"
                sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals"
                onLoad={attachPreviewPickerListener}
              />
            ) : (
              <div className="preview-empty-state">
                <Globe size={28} color="var(--text-muted)" />
                <div>Click <strong>Start Dev Preview</strong> or enter a local <code>http://localhost:...</code> URL above.</div>
              </div>
            )}
          </div>

          <details className="preview-logs-details" data-testid="preview-logs-viewer" open={previewStatus.logs.length > 0}>
            <summary className="panel-details-summary" style={{ fontSize: 12 }}>
              <Terminal size={12} />
              <span>Dev Server Logs ({previewStatus.logs.length})</span>
            </summary>
            <div className="preview-logs-body">
              {previewStatus.logs.length === 0 ? (
                <div style={{ color: 'var(--text-subtle)' }}>No preview output yet.</div>
              ) : (
                previewStatus.logs.slice(-25).map((line, i) => (
                  <div key={i} className="preview-log-line">
                    {line}
                  </div>
                ))
              )}
            </div>
          </details>
        </div>
      ) : (
        <div className="code-panel-body">
          {treeOpen && (
            <div className="code-mini-tree">
              <div className="code-tree-header">
                <span>{t('code.explorer')}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={t('code.newFile')}
                    aria-label={t('code.newFile')}
                    onClick={() => setShowNewFile((prev) => !prev)}
                  >
                    <FilePlus2 size={12} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={t('code.refresh')}
                    aria-label={t('code.refresh')}
                    onClick={() => void onRefreshTree()}
                  >
                    <RefreshCw size={12} />
                  </button>
                </div>
              </div>
              {tree ? (
                <MiniTreeNode
                  node={tree}
                  depth={0}
                  activePath={activeFilePath}
                  agentCursors={activeBotCursors}
                  onSelect={onSelectFile}
                />
              ) : (
                <div style={{ padding: 10, fontSize: 12, color: 'var(--text-muted)' }}>Loading files...</div>
              )}
            </div>
          )}

          <div className="code-viewport">
            <div className="code-file-bar" data-testid="code-file-bar">
              <div className="code-file-bar-meta">
                <FileCode2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                <span className="code-file-breadcrumb" title={activeFilePath || t('code.selectFile')}>
                  {activeFilePath || t('code.selectFile')}
                </span>
                {lang && <span className="badge">{lang}</span>}
                {activeFilePath && (
                  <span className="badge num-tabular">{effectiveLineCount}L</span>
                )}
                {activeBotCursors.map((cur) => (
                  <button
                    key={cur.botId}
                    type="button"
                    className="code-bot-presence-chip"
                    data-testid={`code-bot-presence-${cur.botId}`}
                    style={{ borderColor: `${cur.color}66`, color: cur.color }}
                    title={`${cur.botName} ${cur.action} ${cur.path} (L${cur.activeLine})`}
                    onClick={() => {
                      onSelectFile(cur.path);
                      setViewMode('code');
                    }}
                  >
                    <span className="code-bot-presence-dot" style={{ background: cur.color }} />
                    <span>{cur.botName}</span>
                    <span className="num-tabular" style={{ opacity: 0.8 }}>
                      L{cursorAnimLineByBot[cur.botId] ?? cur.activeLine}
                    </span>
                  </button>
                ))}
              </div>

              {activeFilePath && (
                <div className="code-file-bar-actions">
                  <button
                    type="button"
                    data-testid="inline-edit-ctrlk-btn"
                    className={`pill-btn ${inlineBarOpen ? 'primary' : ''}`}
                    style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                    onClick={openInlineEditBar}
                    title="Inline AI Edit (Ctrl+K)"
                  >
                    <Edit3 size={11} /> Ctrl+K
                  </button>
                  {!editing ? (
                    <button
                      type="button"
                      data-testid="code-edit-toggle-btn"
                      className="pill-btn"
                      style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                      onClick={() => {
                        setViewMode('code');
                        setEditing(true);
                      }}
                    >
                      <Edit3 size={11} /> Edit
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="code-save-btn"
                      className="pill-btn primary"
                      style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                      disabled={saving}
                      onClick={() => void handleSave()}
                    >
                      <Save size={11} /> Save
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 24, height: 24 }}
                    title={copiedFile ? 'Copied' : 'Copy file contents'}
                    aria-label="Copy file contents"
                    onClick={() => void handleCopyFile()}
                  >
                    {copiedFile ? <Check size={12} color="var(--ok)" /> : <Copy size={12} />}
                  </button>
                  <button
                    type="button"
                    className={`icon-btn ${wordWrap ? 'active' : ''}`}
                    style={{ width: 24, height: 24 }}
                    title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
                    aria-label="Toggle word wrap"
                    onClick={() => setWordWrap((prev) => !prev)}
                  >
                    <WrapText size={12} />
                  </button>
                </div>
              )}
            </div>
            {errMsg && !activeWriteOverlay && <div style={{ padding: '8px 12px', color: 'var(--danger)', fontSize: 12 }}>{errMsg}</div>}
            {statusMsg && <div style={{ padding: '6px 12px', color: 'var(--ok)', fontSize: 12 }}>{statusMsg}</div>}

            {pendingRiskConfirm && (
              <div className="safety-warning-banner" data-testid="safety-warning-banner" role="alert">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <AlertTriangle size={15} color="var(--warn)" style={{ flexShrink: 0 }} />
                  <strong>Security &amp; Hallucination Guard Warning</strong>
                </div>
                <ul style={{ margin: '4px 0', paddingLeft: 18, fontSize: 12 }}>
                  {pendingRiskConfirm.risks.map((r, i) => (
                    <li key={i}>
                      <strong>{r.label}:</strong> <code>{r.snippet}</code>
                    </li>
                  ))}
                </ul>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="pill-btn"
                    style={{ minHeight: 26, fontSize: 11.5 }}
                    data-testid="safety-cancel-btn"
                    onClick={() => setPendingRiskConfirm(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 26, fontSize: 11.5 }}
                    data-testid="safety-confirm-save-btn"
                    onClick={() =>
                      void performWriteToDisk(
                        pendingRiskConfirm.nextContent,
                        pendingRiskConfirm.source === 'inline_ai'
                          ? 'Inline AI edit applied (confirmed).'
                          : 'File saved to disk (confirmed).',
                      )
                    }
                  >
                    Apply / Save Anyway
                  </button>
                </div>
              </div>
            )}

            {(inlineBarOpen || autoRunDiffVisible) && activeFilePath && (
              <div
                className="inline-ai-diff-bar inline-diff-bar floating-diff-bar"
                data-testid="inline-ai-diff-bar"
              >
                {inlineBarOpen ? (
                  <>
                    <form onSubmit={handleSubmitInlineAi} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span className="badge blue num-tabular">
                        Ctrl+K · L{selStart ?? 1}-{selEnd ?? Math.min(Math.max(effectiveLineCount, 1), (selStart ?? 1) + 30)}
                      </span>
                      <input
                        ref={inlineInputRef}
                        className="studio-input compact"
                        style={{ flex: 1, minWidth: 160 }}
                        data-testid="inline-ai-instruction-input"
                        value={inlineInstruction}
                        onChange={(e) => setInlineInstruction(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            handleRejectInlinePatch();
                          }
                        }}
                        placeholder="Describe inline code edit (e.g. Add null check and return error)..."
                      />
                      <button
                        type="submit"
                        className="pill-btn primary"
                        style={{ minHeight: 28, fontSize: 12 }}
                        data-testid="inline-ai-submit-btn"
                        disabled={inlineBusy || !inlineInstruction.trim()}
                      >
                        <Edit3 size={12} /> {inlineBusy ? 'Generating...' : 'Generate'}
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 28, fontSize: 12 }}
                        data-testid="inline-ai-cancel-btn"
                        onClick={handleRejectInlinePatch}
                      >
                        <X size={12} />
                      </button>
                    </form>

                    {inlineError && (
                      <div style={{ fontSize: 12, color: 'var(--danger)' }}>{inlineError}</div>
                    )}

                    {inlinePatch && (
                      <div style={{ display: 'grid', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span className="badge num-tabular" data-testid="inline-diff-hunk-counter">
                              Hunk {visibleHunks.length > 0 ? safeHunkIndex + 1 : 1}/{Math.max(1, visibleHunks.length)}
                            </span>
                            {visibleHunks.length > 1 && (
                              <>
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 24, fontSize: 11 }}
                                  data-testid="inline-diff-prev-hunk-btn"
                                  onClick={() =>
                                    setActiveHunkIndex((idx) => (idx - 1 + visibleHunks.length) % visibleHunks.length)
                                  }
                                >
                                  Prev Hunk
                                </button>
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 24, fontSize: 11 }}
                                  data-testid="inline-diff-next-hunk-btn"
                                  onClick={() =>
                                    setActiveHunkIndex((idx) => (idx + 1) % visibleHunks.length)
                                  }
                                >
                                  Next Hunk
                                </button>
                              </>
                            )}
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="pill-btn"
                              style={{ minHeight: 26, fontSize: 11.5 }}
                              data-testid="inline-ai-reject-btn"
                              onClick={handleRejectInlinePatch}
                            >
                              <X size={12} /> Reject
                            </button>
                            <button
                              type="button"
                              className="pill-btn primary"
                              style={{ minHeight: 26, fontSize: 11.5 }}
                              data-testid="inline-ai-accept-btn"
                              disabled={saving}
                              onClick={() => void handleAcceptInlinePatch()}
                            >
                              <Check size={12} /> Accept
                            </button>
                          </div>
                        </div>
                        <pre className="diff-view" data-testid="inline-ai-diff-preview" style={{ maxHeight: 180, margin: 0 }}>
                          {((activeFloatingHunk ? activeFloatingHunk.lines.join('\n') : inlinePatch.diff) || '').split('\n').map((l, i) => (
                            <div
                              key={i}
                              className={
                                l.startsWith('+') && !l.startsWith('+++')
                                  ? 'diff-line-add'
                                  : l.startsWith('-') && !l.startsWith('---')
                                    ? 'diff-line-del'
                                    : ''
                              }
                            >
                              {l}
                            </div>
                          ))}
                        </pre>
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="badge blue">Inline Diff</span>
                        <span className="badge num-tabular" data-testid="inline-diff-hunk-counter">
                          Hunk {safeHunkIndex + 1}/{Math.max(1, visibleHunks.length)}
                        </span>
                        {activeFloatingHunk && (
                          <span className="num-tabular" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            L{activeFloatingHunk.startLine}-{activeFloatingHunk.endLine}
                          </span>
                        )}
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 24, fontSize: 11 }}
                          data-testid="inline-diff-prev-hunk-btn"
                          disabled={visibleHunks.length <= 1}
                          onClick={() =>
                            setActiveHunkIndex((idx) => (idx - 1 + visibleHunks.length) % visibleHunks.length)
                          }
                        >
                          Prev Hunk
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 24, fontSize: 11 }}
                          data-testid="inline-diff-next-hunk-btn"
                          disabled={visibleHunks.length <= 1}
                          onClick={() =>
                            setActiveHunkIndex((idx) => (idx + 1) % visibleHunks.length)
                          }
                        >
                          Next Hunk
                        </button>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 26, fontSize: 11.5 }}
                          onClick={openInlineEditBar}
                        >
                          <Edit3 size={12} /> Ctrl+K
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 26, fontSize: 11.5 }}
                          data-testid="inline-ai-reject-btn"
                          disabled={autoDiffBusy}
                          onClick={() => void handleRevertAutoDiff()}
                        >
                          <X size={12} /> Reject
                        </button>
                        {allUnacceptedDiffKeys.length > 1 && (
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ minHeight: 26, fontSize: 11.5 }}
                            data-testid="inline-ai-accept-all-btn"
                            disabled={autoDiffBusy}
                            onClick={handleAcceptAllAutoDiffs}
                          >
                            <Check size={12} /> Accept All ({allUnacceptedDiffKeys.length})
                          </button>
                        )}
                        <button
                          type="button"
                          className="pill-btn primary"
                          style={{ minHeight: 26, fontSize: 11.5 }}
                          data-testid="inline-ai-accept-btn"
                          disabled={autoDiffBusy}
                          onClick={handleDismissAutoDiff}
                        >
                          <Check size={12} /> Accept
                        </button>
                      </div>
                    </div>

                    {activeFloatingHunk && (
                      <pre className="diff-view" data-testid="inline-ai-diff-preview" style={{ maxHeight: 150, margin: 0 }}>
                        {activeFloatingHunk.lines.map((l, i) => (
                          <div
                            key={i}
                            className={
                              l.startsWith('+') && !l.startsWith('+++')
                                ? 'diff-line-add'
                                : l.startsWith('-') && !l.startsWith('---')
                                  ? 'diff-line-del'
                                  : ''
                            }
                          >
                            {l}
                          </div>
                        ))}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}

            {!activeFilePath ? (
              <div style={{ padding: 24, color: 'var(--text-muted)', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
                <Code2 size={16} /> Select a file on the left or ask the agent to edit code.
              </div>
            ) : loading ? (
              <div style={{ padding: 16, color: 'var(--text-muted)', fontSize: 12.5 }}>Loading file...</div>
            ) : editing ? (
              <textarea
                ref={editorTextareaRef}
                data-testid="code-editor-textarea"
                className={`code-editor-textarea ${isSensitiveFile ? 'privacy-sensitive' : ''}`}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void handleSave();
                  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                    e.preventDefault();
                    openInlineEditBar();
                  }
                }}
                spellCheck={false}
              />
            ) : (
              <>
                {selStart !== null && (
                  <div className="line-action-bar">
                    <span className="num-tabular" style={{ fontSize: 12 }}>
                      Selected: lines {selStart}{selEnd && selEnd !== selStart ? `–${selEnd}` : ''}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, padding: '0 9px', fontSize: 11.5 }}
                        onClick={openInlineEditBar}
                      >
                        <Edit3 size={12} /> Inline Edit (Ctrl+K)
                      </button>
                      <button
                        type="button"
                        className="pill-btn primary"
                        style={{ minHeight: 24, padding: '0 10px', fontSize: 11.5 }}
                        onClick={sendRangeToAi}
                      >
                        <Code2 size={12} /> Send to AI
                      </button>
                    </div>
                  </div>
                )}
                <div
                  ref={codeViewerRef}
                  className={`code-viewer-lines ${wordWrap ? 'wrap-lines' : ''} ${isSensitiveFile ? 'privacy-sensitive' : ''}`}
                  data-testid="code-viewer-lines"
                  style={{ position: 'relative' }}
                >
                  {(activeWriteOverlay ? activeWriteOverlay.lines : lines).map((lnText, idx) => {
                    const lineNo = idx + 1;
                    const isSel = selStart !== null && selEnd !== null && lineNo >= selStart && lineNo <= selEnd;
                    const activeBotOnLine = effectiveDisplayCursors.find((cur) => {
                      const animLn =
                        activeWriteOverlay?.activeLine ?? cursorAnimLineByBot[cur.botId] ?? cur.activeLine;
                      return animLn === lineNo;
                    });
                    const isLiveCaretLine = Boolean(
                      activeWriteOverlay && activeWriteOverlay.activeLine === lineNo,
                    );
                    const isAi =
                      (highlightRange !== null &&
                        lineNo >= highlightRange.start &&
                        lineNo <= highlightRange.end) ||
                      (autoRunDiffVisible &&
                        activeFloatingHunk !== null &&
                        lineNo >= activeFloatingHunk.startLine &&
                        lineNo <= activeFloatingHunk.endLine) ||
                      Boolean(activeBotOnLine);
                    return (
                      <div
                        key={lineNo}
                        data-line-number={lineNo}
                        className={`code-line-row ${isSel ? 'selected' : ''} ${isAi ? 'ai-highlight' : ''} ${activeBotOnLine ? 'agent-cursor-line' : ''}`}
                        style={
                          activeBotOnLine
                            ? {
                                boxShadow: `inset 3px 0 0 ${activeBotOnLine.color}`,
                                background: `${activeBotOnLine.color}1a`,
                              }
                            : undefined
                        }
                        onClick={(ev) => handleLineClick(lineNo, ev.shiftKey)}
                      >
                        <span className="code-line-num">{lineNo}</span>
                        <span className="code-line-text hljs">
                          <span dangerouslySetInnerHTML={{ __html: renderHighlightedLine(lnText, lang) }} />
                          {isLiveCaretLine && (
                            <span
                              className="code-live-typing-caret"
                              style={{ backgroundColor: activeWriteOverlay?.color || '#3b82f6' }}
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      </div>
                    );
                  })}

                  {effectiveDisplayCursors.length > 0 && (
                    <div className="code-agent-cursor-layer" data-testid="code-agent-cursor-layer" aria-hidden="true">
                      {effectiveDisplayCursors.map((cur) => {
                        const animLine =
                          activeWriteOverlay?.activeLine ??
                          cursorAnimLineByBot[cur.botId] ??
                          cur.activeLine ??
                          cur.startLine ??
                          1;
                        const coords = cursorCoordsByBot[cur.botId] || {
                          top: Math.max(8, (animLine - 1) * 19 + 4),
                          left: 112,
                          line: animLine,
                        };
                        const actionWord =
                          cur.action === 'reading'
                            ? 'Reading'
                            : cur.action === 'writing'
                              ? 'Writing'
                              : 'Editing';
                        return (
                          <div
                            key={cur.botId}
                            className="code-agent-cursor-pointer"
                            data-testid={`code-agent-cursor-${cur.botId}`}
                            style={{
                              transform: `translate3d(${coords.left}px, ${coords.top}px, 0)`,
                            }}
                          >
                            <svg
                              width="18"
                              height="18"
                              viewBox="0 0 24 24"
                              fill="none"
                              style={{ filter: 'drop-shadow(0 2px 5px rgba(0,0,0,0.65))' }}
                            >
                              <path
                                d="M4 2.5L20 11.2L12.6 13.6L9.4 20.8L4 2.5Z"
                                fill={cur.color}
                                stroke="#0b0c10"
                                strokeWidth="1.6"
                                strokeLinejoin="round"
                              />
                            </svg>
                            <span
                              className="code-agent-cursor-tag"
                              style={{
                                background: cur.color,
                                color: '#090a0f',
                              }}
                            >
                              {cur.botName} &middot; {actionWord} L{coords.line}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {terminalOpen && workspaceRoot && !(viewMode === 'tools' && toolsTab === 'terminal') && (
        <div className="code-terminal-drawer" data-testid="code-terminal-drawer">
          <form onSubmit={handleRunQuickTerminal} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Terminal size={13} color="var(--text-muted)" />
            <input
              className="studio-input compact"
              style={{ flex: 1 }}
              data-testid="code-terminal-input"
              value={terminalCmdInput}
              onChange={(e) => setTerminalCmdInput(e.target.value)}
              placeholder="Run test or command (e.g. node --test tests/payment.test.js)"
            />
            <button
              type="submit"
              className="pill-btn primary"
              style={{ minHeight: 28, fontSize: 11.5 }}
              data-testid="code-terminal-run-btn"
              disabled={terminalBusy || !terminalCmdInput.trim()}
            >
              {terminalBusy ? 'Running...' : 'Run'}
            </button>
          </form>
          {terminalError && <div style={{ fontSize: 11.5, color: 'var(--danger)' }}>{terminalError}</div>}
          {terminalResult && (() => {
            const termFailed =
              terminalResult.exit_code !== 0 ||
              Boolean(terminalResult.timed_out) ||
              Boolean(terminalResult.canceled);
            const termStdout = terminalResult.stdout ?? terminalResult.stdout_preview ?? '';
            const termStderr = terminalResult.stderr ?? terminalResult.stderr_preview ?? '';
            const combinedOutput =
              terminalResult.full_log ||
              [termStdout, termStderr].filter(Boolean).join('\n') ||
              '(no output)';
            return (
            <div className="terminal-output-card" data-testid="code-terminal-output">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className={`badge ${termFailed ? 'danger' : 'ok'}`}>
                  Exit code: {terminalResult.exit_code ?? (terminalResult.timed_out ? 'timeout' : 'canceled')}
                </span>
                {termFailed && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 24, padding: '0 10px', fontSize: 11.5 }}
                    data-testid="terminal-fix-error-btn"
                    onClick={() => {
                      const prompt = extractFocusedTerminalError(terminalCmdInput, terminalResult);
                      if (onDispatchSnippetToChat) onDispatchSnippetToChat(prompt);
                      else onSendSnippetToChat(prompt);
                    }}
                  >
                    <Wrench size={12} /> Ask Bot
                  </button>
                )}
              </div>
              <pre className="diff-view" style={{ maxHeight: 120, margin: 0 }}>
                {combinedOutput}
              </pre>
            </div>
            );
          })()}
        </div>
      )}
    </aside>
  );
};

const MiniTreeNode: React.FC<{
  node: FolderTreeNode;
  depth: number;
  activePath: string | null;
  agentCursors: AgentCodeCursor[];
  onSelect: (rel: string) => void;
}> = ({ node, depth, activePath, agentCursors, onSelect }) => {
  const [open, setOpen] = useState(depth < 2);
  const isDir = node.kind === 'dir';
  const relPath = node.relative_path ?? (node as any).path ?? '';
  const active = !isDir && Boolean(relPath) && activePath === relPath;
  const nodeNorm = relPath.replace(/\\/g, '/').toLowerCase();
  const activeCursor =
    !isDir && nodeNorm
      ? agentCursors.find((c) => (c.path || '').replace(/\\/g, '/').toLowerCase() === nodeNorm)
      : undefined;

  return (
    <div>
      <button
        type="button"
        className={`mini-tree-item ${active ? 'active' : ''}`}
        style={{ paddingLeft: depth * 10 + 8 }}
        onClick={() => (isDir ? setOpen(!open) : onSelect(relPath))}
      >
        {isDir ? (
          open ? <ChevronDown size={12} /> : <ChevronRight size={12} />
        ) : (
          <span style={{ width: 12 }} />
        )}
        {isDir ? (
          <Folder size={13} color="var(--accent-blue)" />
        ) : (
          <FileCode2 size={13} color={active ? 'var(--accent-blue)' : 'var(--text-muted)'} />
        )}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
          {node.name}
        </span>
        {activeCursor && (
          <span
            className="code-tree-bot-dot"
            style={{ background: activeCursor.color }}
            title={`${activeCursor.botName} ${activeCursor.action} L${activeCursor.activeLine}`}
          />
        )}
      </button>
      {isDir &&
        open &&
        (node.children || []).map((c) => (
          <MiniTreeNode
            key={c.relative_path || (c as any).path || c.name}
            node={c}
            depth={depth + 1}
            activePath={activePath}
            agentCursors={agentCursors}
            onSelect={onSelect}
          />
        ))}
    </div>
  );
};

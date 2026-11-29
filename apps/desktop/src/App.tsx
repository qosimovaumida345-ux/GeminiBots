import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  ChevronDown,
  Code2,
  Cpu,
  FolderOpen,
  Gauge,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Puzzle,
  Send,
  Settings,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import {
  detectRuntimeConnection,
  RuntimeApiClient,
  type ApprovalRequestPayload,
  type BotProfile,
  type ChatMessage,
  type ContextBreakdown,
  type ExecutionMode,
  type FolderTreeNode,
  type ModelMetadata,
  type PermissionProfile,
  type ProviderConfig,
  type RunEvent,
} from './lib/runtime';
import { renderSafeMarkdown } from './lib/markdown';
import { ApprovalCard } from './components/ApprovalCard';
import { FolderTreeViewer } from './components/FolderTreeViewer';
import { ActivityVisualizer } from './components/ActivityVisualizer';
import { ThinkingDrawer } from './components/ThinkingDrawer';
import { LivePlanAndSubagents, type PlanStepItem, type SubagentLaneItem } from './components/LivePlanAndSubagents';
import {
  GeminiBot3D,
  getDefaultAvatarForBot,
  type BotAvatarConfig,
  type BotMood,
} from './components/GeminiBot3D';
import { BotStudioView } from './components/BotStudioView';
import { GoogleAuthModal, type GoogleAuthStatus } from './components/GoogleAuthModal';
import { ModelsStudioView, type ModelPreference } from './components/ModelsStudioView';
import { WorkspaceCodePanel, type ChangedFileEntry } from './components/WorkspaceCodePanel';
import { ExtensionsView, SchedulesView } from './components/SecondaryViews';
import { SettingsView } from './components/SettingsView';

type ActiveView = 'chat' | 'bots' | 'models' | 'extensions' | 'schedules' | 'settings';

const STARTER_PROMPTS = [
  'Loyiha arxitekturasini qisqa tushuntir',
  'Oxirgi xatoni top va unit test yoz',
  'Papka tuzilmasini ko‘rsat',
  'Kodning kerakli qatorini o‘zgartir va tekshir',
];

export function App() {
  const [client, setClient] = useState<RuntimeApiClient | null>(null);
  const [view, setView] = useState<ActiveView>('chat');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [fontMode, setFontMode] = useState<'sans' | 'serif' | 'mono'>('sans');
  const [fontSize, setFontSize] = useState<string>('14px');
  const [reducedMotion, setReducedMotion] = useState(false);

  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelMetadata[]>([]);
  const [modelPrefs, setModelPrefs] = useState<Record<string, ModelPreference>>({});
  const [showModelPopover, setShowModelPopover] = useState(false);

  const [bots, setBots] = useState<BotProfile[]>([]);
  const [avatarMap, setAvatarMap] = useState<Record<string, BotAvatarConfig>>({});
  const [googleAuthStatus, setGoogleAuthStatus] = useState<GoogleAuthStatus | null>(null);
  const [showGoogleAuthModal, setShowGoogleAuthModal] = useState(false);

  const [conversations, setConversations] = useState<any[]>([]);
  const [activeConvId, setActiveConvId] = useState<string>('conv_default');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draftByConv, setDraftByConv] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<{ name: string; size: number; content: string }[]>([]);

  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  const [workspaceTree, setWorkspaceTree] = useState<FolderTreeNode | null>(null);
  const [codePanelOpen, setCodePanelOpen] = useState(false);
  const [activeCodeFile, setActiveCodeFile] = useState<string | null>(null);
  const [changedFiles, setChangedFiles] = useState<Record<string, ChangedFileEntry>>({});
  const [aiHighlightRange, setAiHighlightRange] = useState<{ start: number; end: number } | null>(null);

  const [selectedBotId, setSelectedBotId] = useState<string>('bot_koordinator');
  const [selectedProviderId, setSelectedProviderId] = useState<string>('openrouter');
  const [selectedModelId, setSelectedModelId] = useState<string>('google/gemini-2.5-flash');
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('execute');
  const [permissionProfile, setPermissionProfile] = useState<PermissionProfile>('ask_every_time');

  const [globalSystemPrompt, setGlobalSystemPrompt] = useState('');
  const [workspaceSystemPrompt, setWorkspaceSystemPrompt] = useState('');

  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [runStatusText, setRunStatusText] = useState<string>('');
  const [runStatusState, setRunStatusState] = useState<'idle' | 'running' | 'waiting' | 'error'>('idle');
  const [runEvents, setRunEvents] = useState<RunEvent[]>([]);
  const [livePlanSteps, setLivePlanSteps] = useState<PlanStepItem[]>([]);
  const [liveSubagents, setLiveSubagents] = useState<SubagentLaneItem[]>([]);
  const [pendingApproval, setPendingApproval] = useState<ApprovalRequestPayload | null>(null);
  const [justFinishedHappy, setJustFinishedHappy] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showContextModal, setShowContextModal] = useState(false);
  const [contextBreakdown, setContextBreakdown] = useState<ContextBreakdown | null>(null);
  const [isComposingIme, setIsComposingIme] = useState(false);

  const unsubSseRef = useRef<(() => void) | null>(null);
  const happyTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const currentDraft = draftByConv[activeConvId] ?? '';
  const setCurrentDraft = (val: string) =>
    setDraftByConv((prev) => ({ ...prev, [activeConvId]: val }));

  const refreshWorkspaceTree = async (apiClient: RuntimeApiClient, wsRoot: string) => {
    try {
      const r = await apiClient.req<{ tree: FolderTreeNode }>('/api/workspaces/tree', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: wsRoot, max_depth: 5 }),
      });
      setWorkspaceTree(r.tree);
    } catch {}
  };

  const bootStudio = async () => {
    const conn = await detectRuntimeConnection();
    for (let i = 0; i < 30; i++) {
      try {
        const h = await fetch(`${conn.baseUrl}/healthz`);
        if (h.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    const api = new RuntimeApiClient(conn);
    setClient(api);
    await loadInitialData(api);
  };

  const loadInitialData = async (api: RuntimeApiClient) => {
    const [provRes, modRes, botRes, convRes, setRes, authRes] = await Promise.all([
      api.req<{ providers: ProviderConfig[] }>('/api/providers'),
      api.req<{ models: ModelMetadata[] }>('/api/models'),
      api.req<{ bots: BotProfile[] }>('/api/bots'),
      api.req<{ conversations: any[] }>('/api/conversations'),
      api.req<{ settings: Record<string, { value: string }> }>('/api/settings?scope=global'),
      api.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status').catch(() => ({ auth: null })),
    ]);

    setProviders(provRes.providers);
    setModels(modRes.models);
    setBots(botRes.bots);
    setConversations(convRes.conversations);
    if (authRes?.auth) setGoogleAuthStatus(authRes.auth);

    const parsedAvatars: Record<string, BotAvatarConfig> = {};
    const parsedModelPrefs: Record<string, ModelPreference> = {};
    for (const [k, entry] of Object.entries(setRes.settings || {})) {
      if (k.startsWith('bot_avatar:') && entry?.value) {
        try {
          parsedAvatars[k.slice('bot_avatar:'.length)] = JSON.parse(entry.value);
        } catch {}
      } else if (k.startsWith('model_prefs:') && entry?.value) {
        try {
          parsedModelPrefs[k.slice('model_prefs:'.length)] = JSON.parse(entry.value);
        } catch {}
      }
    }
    setAvatarMap(parsedAvatars);
    setModelPrefs(parsedModelPrefs);

    const gSys = setRes.settings?.system_prompt?.value || '';
    const fm = (setRes.settings?.font_mode?.value as 'sans' | 'serif' | 'mono') || 'sans';
    const fs = setRes.settings?.font_size?.value || '14px';
    const rm = setRes.settings?.reduced_motion?.value === 'true';
    setGlobalSystemPrompt(gSys);
    setFontMode(fm);
    setFontSize(fs);
    setReducedMotion(rm);

    if (modRes.models.length > 0) {
      setSelectedProviderId(modRes.models[0].provider_id);
      setSelectedModelId(modRes.models[0].id);
    }

    const hasAnyConfiguredKey = provRes.providers.some((p) => p.has_key);
    const isGoogleSignedIn = Boolean(authRes?.auth?.signed_in);
    if (!hasAnyConfiguredKey && !isGoogleSignedIn && !localStorage.getItem('gemini_bots_onboarding_dismissed')) {
      setShowOnboarding(true);
    }
  };

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    bootStudio().catch((e) => setRunStatusText(`Runtime ulanish xatosi: ${e.message}`));
    return () => {
      unsubSseRef.current?.();
      if (happyTimerRef.current) window.clearTimeout(happyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.setAttribute('data-font', fontMode);
    document.documentElement.setAttribute('data-reduced-motion', String(reducedMotion));
    document.documentElement.style.setProperty('--prose-size', fontSize);
  }, [fontMode, fontSize, reducedMotion]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth' });
  }, [messages, runEvents, pendingApproval, reducedMotion]);

  const activeModelMeta = useMemo(
    () => models.find((m) => m.id === selectedModelId && m.provider_id === selectedProviderId) || null,
    [models, selectedModelId, selectedProviderId],
  );

  const activeBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) || bots[0] || null,
    [bots, selectedBotId],
  );

  const activeBotAvatar = useMemo(
    () =>
      activeBot
        ? avatarMap[activeBot.id] || getDefaultAvatarForBot(activeBot.id, activeBot.role)
        : getDefaultAvatarForBot('bot_koordinator', 'coordinator'),
    [activeBot, avatarMap],
  );

  const activeBotMood: BotMood = useMemo(() => {
    if (runStatusState === 'error') return 'error';
    if (pendingApproval) return 'waiting';
    if (activeRunId) {
      const last = runEvents[runEvents.length - 1];
      if (last && (last.kind === 'tool_started' || last.kind === 'subagent_started')) {
        return 'working';
      }
      return 'thinking';
    }
    if (justFinishedHappy) return 'happy';
    if (currentDraft.trim().length > 0) return 'listening';
    return 'idle';
  }, [runStatusState, pendingApproval, activeRunId, runEvents, justFinishedHappy, currentDraft]);

  useEffect(() => {
    if (!client) return;
    const convText = messages.map((m) => m.content).join('\n');
    const attText = attachments.map((a) => a.content).join('\n');
    client
      .req<{ breakdown: ContextBreakdown }>('/api/context/breakdown', {
        method: 'POST',
        body: JSON.stringify({
          model_id: selectedModelId,
          context_limit: activeModelMeta?.context_length ?? null,
          reserved_output_tokens: 8000,
          system_prompt: `${globalSystemPrompt}\n${workspaceSystemPrompt}`,
          conversation_text: convText,
          skill_metadata_text: '',
          tool_schemas_text: '19 agent tools',
          attachments_text: attText,
          tool_results_text: '',
        }),
      })
      .then((r) => setContextBreakdown(r.breakdown))
      .catch(() => {});
  }, [client, messages, attachments, selectedModelId, activeModelMeta, globalSystemPrompt, workspaceSystemPrompt]);

  const handleAvatarChange = async (botId: string, next: BotAvatarConfig) => {
    setAvatarMap((prev) => ({ ...prev, [botId]: next }));
    if (!client) return;
    await client.req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        scope: 'global',
        key: `bot_avatar:${botId}`,
        value: JSON.stringify(next),
      }),
    });
  };

  const handleSaveModelPref = async (modelId: string, pref: ModelPreference) => {
    setModelPrefs((prev) => ({ ...prev, [modelId]: pref }));
    if (!client) return;
    await client.req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        scope: 'global',
        key: `model_prefs:${modelId}`,
        value: JSON.stringify(pref),
      }),
    });
  };

  const handlePickWorkspace = async () => {
    if (!client) return;
    let chosenPath: string | null = null;
    if ((window as any).__TAURI_INTERNALS__) {
      try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const dir = await open({ directory: true, multiple: false, title: 'Loyiha papkasini tanlang' });
        if (typeof dir === 'string') chosenPath = dir;
      } catch {}
    }
    if (!chosenPath) {
      chosenPath = window.prompt(
        'Loyiha papkasining to‘liq yo‘lini kiriting:',
        workspaceRoot || 'C:\\Users\\user\\Desktop\\Gemini Bots',
      );
    }
    if (!chosenPath) return;
    const res = await client.req<{ root_path: string }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ root_path: chosenPath }),
    });
    setWorkspaceRoot(res.root_path);
    const [wsSet] = await Promise.all([
      client.req<{ settings: Record<string, { value: string }> }>(
        `/api/settings?scope=${encodeURIComponent(`workspace:${res.root_path}`)}`,
      ),
      refreshWorkspaceTree(client, res.root_path),
    ]);
    setWorkspaceSystemPrompt(wsSet.settings?.system_prompt?.value || '');
    setCodePanelOpen(true);
    setView('chat');
  };

  const handleAttachFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    Array.from(files).forEach((f) => {
      const reader = new FileReader();
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          { name: f.name, size: f.size, content: String(reader.result || '') },
        ]);
      };
      reader.readAsText(f);
    });
    e.target.value = '';
  };

  const handleSend = async () => {
    if (!client || !currentDraft.trim() || activeRunId) return;
    const promptText = currentDraft.trim();
    setCurrentDraft('');
    const sentAtts = attachments.map((a) => ({ name: a.name, size: a.size, content: a.content }));
    setAttachments([]);

    const streamMsgId = `a_stream_${Date.now()}`;
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: promptText,
      attachments: sentAtts.map((a) => ({ name: a.name, size: a.size })),
    };
    const placeholderAssistant: ChatMessage = {
      id: streamMsgId,
      role: 'assistant',
      content: '',
      reasoning_summary: '',
      streaming: true,
    };

    setMessages((prev) => [...prev, userMsg, placeholderAssistant]);
    setRunEvents([]);
    setLivePlanSteps([]);
    setLiveSubagents([]);
    setPendingApproval(null);
    setRunStatusState('running');
    setRunStatusText('So‘rov yuborilmoqda...');

    const pref = modelPrefs[selectedModelId];

    try {
      const res = await client.req<{ run_id: string; status: string }>('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: activeConvId,
          workspace_root: workspaceRoot,
          bot_id: selectedBotId,
          execution_mode: executionMode,
          permission_profile: permissionProfile,
          provider_id: selectedProviderId,
          model_id: selectedModelId,
          user_prompt: promptText,
          attachments: sentAtts,
          async_mode: true,
          temperature: pref?.temperature ?? null,
          max_tokens: pref?.max_tokens ?? null,
        }),
      });

      setActiveRunId(res.run_id);
      unsubSseRef.current?.();
      unsubSseRef.current = client.subscribeRunEvents(res.run_id, 0, (ev: RunEvent) => {
        setRunEvents((prev) => [...prev, ev]);
        if (!['token_delta', 'reasoning_delta'].includes(ev.kind)) {
          setRunStatusText(ev.summary);
        }

        if (ev.kind === 'token_delta') {
          const delta = String(ev.payload?.delta || '');
          setMessages((prev) =>
            prev.map((m) => (m.id === streamMsgId ? { ...m, content: m.content + delta, streaming: true } : m)),
          );
        } else if (ev.kind === 'reasoning_delta') {
          const delta = String(ev.payload?.delta || '');
          setMessages((prev) =>
            prev.map((m) =>
              m.id === streamMsgId
                ? { ...m, reasoning_summary: (m.reasoning_summary || '') + delta, streaming: true }
                : m,
            ),
          );
        } else if (ev.kind === 'folder_tree_artifact' && ev.payload?.tree) {
          setWorkspaceTree(ev.payload.tree as FolderTreeNode);
          setMessages((prev) =>
            prev.map((m) => (m.id === streamMsgId ? { ...m, folder_tree: ev.payload.tree as any } : m)),
          );
        } else if (ev.kind === 'file_opened' && ev.payload?.path) {
          const fp = String(ev.payload.path);
          setActiveCodeFile(fp);
          setAiHighlightRange({
            start: Number(ev.payload.start_line || 1),
            end: Number(ev.payload.end_line || 1),
          });
        } else if (ev.kind === 'file_changed' && ev.payload?.path) {
          const fp = String(ev.payload.path);
          setChangedFiles((prev) => ({
            ...prev,
            [fp]: {
              unifiedDiff: ev.payload.unified_diff ? String(ev.payload.unified_diff) : undefined,
              addedLines: Number(ev.payload.added_lines ?? 0),
              removedLines: Number(ev.payload.removed_lines ?? 0),
              content: ev.payload.content !== undefined ? String(ev.payload.content) : undefined,
            },
          }));
          setActiveCodeFile(fp);
          setCodePanelOpen(true);
          if (workspaceRoot) refreshWorkspaceTree(client, workspaceRoot);
        } else if (ev.kind === 'file_deleted' && ev.payload?.path) {
          const fp = String(ev.payload.path);
          setChangedFiles((prev) => {
            const copy = { ...prev };
            delete copy[fp];
            return copy;
          });
          if (workspaceRoot) refreshWorkspaceTree(client, workspaceRoot);
        } else if (ev.kind === 'plan_updated' && Array.isArray(ev.payload?.steps)) {
          setLivePlanSteps(ev.payload.steps as PlanStepItem[]);
        } else if (ev.kind === 'subagent_started') {
          const tid = String(ev.payload?.task_id || ev.seq);
          setLiveSubagents((prev) => [
            ...prev,
            {
              task_id: tid,
              bot_slug: String(ev.payload?.bot_slug || 'worker'),
              goal: String(ev.payload?.goal || ''),
              status: 'running',
            },
          ]);
        } else if (ev.kind === 'subagent_completed') {
          const tid = String(ev.payload?.task_id || '');
          setLiveSubagents((prev) =>
            prev.map((s) =>
              s.task_id === tid
                ? { ...s, status: 'completed', evidence_count: Number(ev.payload?.evidence_count ?? 0) }
                : s,
            ),
          );
        } else if (ev.kind === 'approval_required') {
          setPendingApproval(ev.payload as unknown as ApprovalRequestPayload);
          setRunStatusState('waiting');
        } else if (ev.kind === 'run_completed') {
          const finalContent = String(ev.payload?.content || '');
          const finalReason = ev.payload?.reasoning_summary ? String(ev.payload.reasoning_summary) : null;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === streamMsgId
                ? {
                    ...m,
                    content: finalContent || m.content,
                    reasoning_summary: finalReason || m.reasoning_summary || null,
                    streaming: false,
                  }
                : m,
            ),
          );
          setRunStatusState('idle');
          setRunStatusText('Vazifa yakunlandi');
          setActiveRunId(null);
          setJustFinishedHappy(true);
          if (happyTimerRef.current) window.clearTimeout(happyTimerRef.current);
          happyTimerRef.current = window.setTimeout(() => setJustFinishedHappy(false), 3200);
          unsubSseRef.current?.();
        } else if (ev.kind === 'run_failed' || ev.kind === 'run_canceled') {
          setMessages((prev) =>
            prev.map((m) => (m.id === streamMsgId ? { ...m, streaming: false } : m)),
          );
          setRunStatusState(ev.kind === 'run_failed' ? 'error' : 'idle');
          setActiveRunId(null);
          unsubSseRef.current?.();
        }
      });
    } catch (err: any) {
      setMessages((prev) => prev.map((m) => (m.id === streamMsgId ? { ...m, streaming: false } : m)));
      setRunStatusState('error');
      setRunStatusText(`Xato: ${err.message}`);
      setActiveRunId(null);
    }
  };

  const handleStop = async () => {
    if (!client || !activeRunId) return;
    await client.req(`/api/runs/${activeRunId}/cancel`, { method: 'POST' });
    setActiveRunId(null);
    setPendingApproval(null);
    setRunStatusState('idle');
    setRunStatusText('Bekor qilindi');
  };

  const handleApprovalDecision = async (approve: boolean) => {
    if (!client || !pendingApproval) return;
    const current = pendingApproval;
    setPendingApproval(null);
    setRunStatusState('running');
    setRunStatusText(approve ? 'Tasdiqlandi — bajarilmoqda...' : 'Rad etildi — agent xabardor qilindi...');
    try {
      const res = await client.req<{ resumed_loop?: boolean; execution_output?: string }>(`/api/approvals/${current.id}`, {
        method: 'POST',
        body: JSON.stringify({
          approve,
          approval_hash: current.approval_hash,
          workspace_root: current.workspace_root,
        }),
      });
      if (!res.resumed_loop) {
        setRunStatusState('idle');
        setActiveRunId(null);
        setMessages((prev) => [
          ...prev,
          {
            id: `appr_${Date.now()}`,
            role: 'assistant',
            content: approve
              ? `Tasdiqlandi va bajarildi:\n\`\`\`\n${res.execution_output || 'Bajarildi'}\n\`\`\``
              : 'Foydalanuvchi tomonidan rad etildi. Diskdagi fayl o‘zgartirilmadi.',
          },
        ]);
      }
    } catch (err: any) {
      setRunStatusState('error');
      setRunStatusText(err.message);
    }
  };

  const handleNewChat = async () => {
    if (!client) return;
    const conv = await client.req<{ id: string }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Yangi suhbat', bot_id: selectedBotId }),
    });
    setActiveConvId(conv.id);
    setMessages([]);
    setRunEvents([]);
    setLivePlanSteps([]);
    setLiveSubagents([]);
    setChangedFiles({});
    setRunStatusText('');
    setView('chat');
  };

  const isHomeEmpty = view === 'chat' && messages.length === 0 && !pendingApproval;
  const changedCount = Object.keys(changedFiles).length;

  return (
    <div className="studio-shell">
      <aside className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`} aria-label="Asosiy navigatsiya">
        <div className="brand-row">
          {sidebarOpen && (
            <div className="brand-id">
              <img src="/brand/gemini-bots-logo.png" alt="Gemini Bots" className="brand-logo" />
              <span className="gemini-gradient-text">Gemini Bots</span>
            </div>
          )}
          <button
            type="button"
            className="pill-btn"
            style={{ padding: '0 8px' }}
            aria-label="Yon panelni yig'ish"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
        </div>

        <button type="button" className={`nav-btn ${view === 'chat' ? 'active' : ''}`} onClick={handleNewChat}>
          <MessageSquarePlus size={16} />
          {sidebarOpen && <span>Yangi suhbat</span>}
        </button>

        {sidebarOpen && <div className="sidebar-section-label">Botlarim (3D)</div>}
        <div className="bot-roster">
          {bots.slice(0, 6).map((b) => {
            const av = avatarMap[b.id] || getDefaultAvatarForBot(b.id, b.role);
            const isSel = b.id === selectedBotId && view === 'chat';
            return (
              <button
                key={b.id}
                type="button"
                className={`bot-roster-item ${isSel ? 'active' : ''}`}
                title={`${b.name} (${b.role})`}
                onClick={() => {
                  setSelectedBotId(b.id);
                  setView('chat');
                }}
              >
                <GeminiBot3D
                  shape={av.shape}
                  finish={av.finish}
                  mood={b.id === selectedBotId ? activeBotMood : 'idle'}
                  size={28}
                />
                {sidebarOpen && (
                  <>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {b.name}
                    </span>
                    {b.id === selectedBotId && <span className="bot-dot" />}
                  </>
                )}
              </button>
            );
          })}
        </div>

        <button type="button" className={`nav-btn ${view === 'bots' ? 'active' : ''}`} onClick={() => setView('bots')}>
          <SlidersHorizontal size={16} />
          {sidebarOpen && <span>Bot Studiyasi</span>}
        </button>
        <button type="button" className={`nav-btn ${view === 'models' ? 'active' : ''}`} onClick={() => setView('models')}>
          <Cpu size={16} />
          {sidebarOpen && <span>Modellar</span>}
        </button>
        <button type="button" className={`nav-btn ${view === 'extensions' ? 'active' : ''}`} onClick={() => setView('extensions')}>
          <Puzzle size={16} />
          {sidebarOpen && <span>Skills / MCP</span>}
        </button>
        <button type="button" className={`nav-btn ${view === 'schedules' ? 'active' : ''}`} onClick={() => setView('schedules')}>
          <CalendarClock size={16} />
          {sidebarOpen && <span>Jadval</span>}
        </button>

        {sidebarOpen && conversations.length > 0 && (
          <div style={{ flex: 1, minHeight: 60, overflowY: 'auto', marginTop: 4, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
            <div style={{ fontSize: 11, color: 'var(--text-subtle)', padding: '0 8px 4px' }}>So&apos;nggi suhbatlar</div>
            {conversations.slice(0, 12).map((c) => (
              <button
                key={c.id}
                type="button"
                className={`nav-btn ${c.id === activeConvId ? 'active' : ''}`}
                onClick={async () => {
                  setActiveConvId(c.id);
                  setView('chat');
                  if (client) {
                    const r = await client.req<{ messages: ChatMessage[] }>(`/api/conversations/${c.id}/messages`);
                    setMessages(r.messages);
                  }
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</span>
              </button>
            ))}
          </div>
        )}

        <div style={{ marginTop: 'auto', display: 'grid', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
          <button
            type="button"
            className="account-dock"
            data-testid="google-auth-btn"
            onClick={() => setShowGoogleAuthModal(true)}
            title="Google bilan kirish"
          >
            {googleAuthStatus?.signed_in && googleAuthStatus.user ? (
              googleAuthStatus.user.picture ? (
                <img
                  src={googleAuthStatus.user.picture}
                  alt={googleAuthStatus.user.name}
                  style={{ width: 28, height: 28, borderRadius: '50%' }}
                />
              ) : (
                <span className="avatar-fallback">
                  {googleAuthStatus.user.name.slice(0, 1).toUpperCase()}
                </span>
              )
            ) : (
              <span className="avatar-fallback">G</span>
            )}
            {sidebarOpen && (
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {googleAuthStatus?.signed_in && googleAuthStatus.user
                    ? googleAuthStatus.user.name
                    : 'Google bilan kirish'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {googleAuthStatus?.signed_in && googleAuthStatus.user
                    ? googleAuthStatus.user.email
                    : 'Bir bosishda ulanish'}
                </div>
              </div>
            )}
          </button>

          <button
            type="button"
            className={`nav-btn ${view === 'settings' ? 'active' : ''}`}
            data-testid="nav-settings-btn"
            onClick={() => setView('settings')}
          >
            <Settings size={16} />
            {sidebarOpen && <span>Sozlamalar</span>}
          </button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-group" style={{ position: 'relative' }}>
            <button type="button" className="pill-btn" data-testid="pick-workspace-btn" onClick={handlePickWorkspace}>
              <FolderOpen size={14} />
              <span>{workspaceRoot ? workspaceRoot.split(/[/\\]/).pop() : 'Loyiha tanlash'}</span>
            </button>

            <button
              type="button"
              className={`pill-btn ${codePanelOpen ? 'primary' : ''}`}
              data-testid="toggle-code-panel-btn"
              onClick={async () => {
                setView('chat');
                const next = !codePanelOpen;
                setCodePanelOpen(next);
                if (next && client && workspaceRoot) {
                  await refreshWorkspaceTree(client, workspaceRoot);
                }
              }}
            >
              <Code2 size={14} />
              <span>Kod / Fayllar</span>
              {changedCount > 0 && (
                <span className="badge ok" style={{ marginLeft: 2 }}>
                  {changedCount}
                </span>
              )}
            </button>

            <div style={{ position: 'relative' }}>
              <button
                type="button"
                className="pill-btn"
                data-testid="topbar-model-btn"
                onClick={() => setShowModelPopover(!showModelPopover)}
              >
                <Cpu size={14} />
                <span>{selectedModelId}</span>
                <ChevronDown size={12} />
              </button>

              {showModelPopover && (
                <div className="model-popover" data-testid="model-quick-popover">
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '2px 4px' }}>
                    Tezkor model tanlash
                  </div>
                  {models.slice(0, 12).map((m) => {
                    const isSel = m.id === selectedModelId && m.provider_id === selectedProviderId;
                    return (
                      <button
                        key={`${m.provider_id}:${m.id}`}
                        type="button"
                        className={`nav-btn ${isSel ? 'active' : ''}`}
                        style={{ minHeight: 32, padding: '5px 8px', fontSize: 12.5 }}
                        onClick={() => {
                          setSelectedProviderId(m.provider_id);
                          setSelectedModelId(m.id);
                          setShowModelPopover(false);
                        }}
                      >
                        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {m.name}
                        </span>
                        <span className="badge">{m.provider_id}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ justifyContent: 'center', marginTop: 4 }}
                    onClick={() => {
                      setShowModelPopover(false);
                      setView('models');
                    }}
                  >
                    Modellar va parametrlarni sozlash...
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="topbar-group">
            <button
              type="button"
              className="pill-btn num-tabular"
              data-testid="context-meter-btn"
              onClick={() => setShowContextModal(true)}
            >
              <Gauge size={14} />
              <span>
                {contextBreakdown?.context_limit
                  ? `${contextBreakdown.usage_percent}% kontekst`
                  : `${contextBreakdown?.next_request_total || 0} tok (Taxminiy)`}
              </span>
            </button>
          </div>
        </header>

        {view === 'chat' && (
          <div className="workspace-split">
            <div className="chat-column">
              <div className={`chat-stage ${isHomeEmpty ? 'empty-stage' : ''}`}>
                <div className="reading-column">
                  {isHomeEmpty ? (
                    <div className="hero-bot-stage">
                      <div className="hero-bot-backdrop">
                        <GeminiBot3D
                          shape={activeBotAvatar.shape}
                          finish={activeBotAvatar.finish}
                          mood={activeBotMood}
                          size={136}
                          interactive
                          label={`${activeBot?.name || 'Koordinator'} 3D`}
                        />
                      </div>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                        <span className="badge blue">
                          {activeBot?.name || 'Koordinator'} &middot; {activeBot?.role || 'coordinator'}
                        </span>
                        <button
                          type="button"
                          className="pill-btn"
                          style={{ minHeight: 24, padding: '0 9px', fontSize: 11.5 }}
                          onClick={() => setView('bots')}
                        >
                          3D Studiya
                        </button>
                      </div>
                      <h1 className="gemini-gradient-text">Salom, nima quramiz?</h1>
                      <p>Oddiy savol bering yoki loyiha papkasini tanlab agentli vazifa yuklang.</p>
                    </div>
                  ) : (
                    <div className="messages-scroll">
                      {messages.map((m) =>
                        m.role === 'user' ? (
                          <div key={m.id} className="msg-user">
                            <div>{m.content}</div>
                            {m.attachments && m.attachments.length > 0 && (
                              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
                                Biriktirilgan: {m.attachments.map((a) => `${a.name} (${Math.ceil(a.size / 1024)} KB)`).join(', ')}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div key={m.id} className="msg-assistant">
                            {m.reasoning_summary && (
                              <ThinkingDrawer reasoning={m.reasoning_summary} isStreaming={Boolean(m.streaming)} />
                            )}
                            {m.content && (
                              <div
                                className="reading-prose"
                                dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(m.content, Boolean(m.streaming)) }}
                              />
                            )}
                            {m.folder_tree && (
                              <FolderTreeViewer
                                tree={m.folder_tree}
                                onOpenFile={(rel) => {
                                  setActiveCodeFile(rel);
                                  setCodePanelOpen(true);
                                }}
                              />
                            )}
                          </div>
                        ),
                      )}

                      <LivePlanAndSubagents planSteps={livePlanSteps} subagents={liveSubagents} />

                      {pendingApproval && (
                        <ApprovalCard approval={pendingApproval} onDecide={handleApprovalDecision} />
                      )}

                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        {(runStatusState !== 'idle' || runStatusText) && (
                          <GeminiBot3D
                            shape={activeBotAvatar.shape}
                            finish={activeBotAvatar.finish}
                            mood={activeBotMood}
                            size={36}
                          />
                        )}
                        <div style={{ flex: 1 }}>
                          <ActivityVisualizer state={runStatusState} statusText={runStatusText} recentEvents={runEvents} />
                        </div>
                      </div>
                      <div ref={messagesEndRef} />
                    </div>
                  )}

                  <div className="composer-rainbow-wrap" data-active={activeRunId !== null ? 'true' : 'false'}>
                    <div className="composer-card">
                      {attachments.length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                          {attachments.map((a, idx) => (
                            <span key={idx} className="badge blue">
                              {a.name} ({Math.max(1, Math.ceil(a.size / 1024))} KB)
                            </span>
                          ))}
                        </div>
                      )}

                      <textarea
                        data-testid="composer-input"
                        className="composer-textarea"
                        placeholder="Vazifa yoki savolingizni yozing... (Enter — yuborish, Shift+Enter — yangi qator)"
                        value={currentDraft}
                        onChange={(e) => setCurrentDraft(e.target.value)}
                        onCompositionStart={() => setIsComposingIme(true)}
                        onCompositionEnd={() => setIsComposingIme(false)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !isComposingIme) {
                            e.preventDefault();
                            handleSend();
                          }
                        }}
                      />

                      <div className="composer-footer">
                        <div className="composer-controls">
                          <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            style={{ display: 'none' }}
                            onChange={handleAttachFile}
                          />
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ minHeight: 30, fontSize: 12 }}
                            aria-label="Fayl biriktirish"
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <Paperclip size={13} /> Fayl
                          </button>

                          <select
                            className="compact-select"
                            aria-label="Bot tanlash"
                            value={selectedBotId}
                            onChange={(e) => setSelectedBotId(e.target.value)}
                          >
                            {bots.map((b) => (
                              <option key={b.id} value={b.id}>
                                {b.name}
                              </option>
                            ))}
                          </select>

                          <select
                            className="compact-select"
                            aria-label="Bajarish usuli"
                            value={executionMode}
                            onChange={(e) => setExecutionMode(e.target.value as ExecutionMode)}
                          >
                            <option value="execute">Bajarish</option>
                            <option value="plan_only">Plan only</option>
                          </select>

                          <select
                            className="compact-select"
                            aria-label="Ruxsat profili"
                            value={permissionProfile}
                            onChange={(e) => setPermissionProfile(e.target.value as PermissionProfile)}
                          >
                            <option value="ask_every_time">Ask every time</option>
                            <option value="auto_approve">Auto approve</option>
                            <option value="full_access">Full access</option>
                          </select>
                        </div>

                        <div>
                          {activeRunId ? (
                            <button type="button" className="pill-btn" data-testid="stop-run-btn" onClick={handleStop}>
                              <Square size={13} /> To&apos;xtatish
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="pill-btn primary"
                              data-testid="send-prompt-btn"
                              disabled={!currentDraft.trim()}
                              onClick={handleSend}
                            >
                              <Send size={13} /> Yuborish
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {isHomeEmpty && (
                    <div className="starter-chips">
                      {STARTER_PROMPTS.map((sample) => (
                        <button
                          key={sample}
                          type="button"
                          className="starter-chip"
                          onClick={() => setCurrentDraft(sample)}
                        >
                          {sample}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {codePanelOpen && client && (
              <WorkspaceCodePanel
                client={client}
                workspaceRoot={workspaceRoot}
                tree={workspaceTree}
                activeFilePath={activeCodeFile}
                changedFiles={changedFiles}
                highlightRange={aiHighlightRange}
                onSelectFile={(p) => {
                  setActiveCodeFile(p);
                  setAiHighlightRange(null);
                }}
                onRefreshTree={async () => {
                  if (workspaceRoot) await refreshWorkspaceTree(client, workspaceRoot);
                }}
                onSendSnippetToChat={(snippetPrompt) => {
                  setCurrentDraft(snippetPrompt);
                }}
                onPickWorkspace={handlePickWorkspace}
                onClose={() => setCodePanelOpen(false)}
              />
            )}
          </div>
        )}

        {view === 'models' && client && (
          <ModelsStudioView
            client={client}
            providers={providers}
            models={models}
            selectedProviderId={selectedProviderId}
            selectedModelId={selectedModelId}
            modelPrefs={modelPrefs}
            onSaveModelPref={handleSaveModelPref}
            onSelectModel={(pid, mid) => {
              setSelectedProviderId(pid);
              setSelectedModelId(mid);
              setView('chat');
            }}
            onReload={() => loadInitialData(client)}
          />
        )}

        {view === 'bots' && client && (
          <BotStudioView
            client={client}
            bots={bots}
            selectedBotId={selectedBotId}
            avatarMap={avatarMap}
            onAvatarChange={handleAvatarChange}
            onSelectForChat={(botId) => {
              setSelectedBotId(botId);
              setView('chat');
            }}
            onReload={() => loadInitialData(client)}
          />
        )}

        {view === 'extensions' && client && (
          <ExtensionsView client={client} workspaceRoot={workspaceRoot} />
        )}

        {view === 'schedules' && client && (
          <SchedulesView client={client} workspaceRoot={workspaceRoot} />
        )}

        {view === 'settings' && client && (
          <SettingsView
            client={client}
            workspaceRoot={workspaceRoot}
            globalSystemPrompt={globalSystemPrompt}
            workspaceSystemPrompt={workspaceSystemPrompt}
            fontMode={fontMode}
            fontSize={fontSize}
            reducedMotion={reducedMotion}
            googleAuthStatus={googleAuthStatus}
            onOpenGoogleAuth={() => setShowGoogleAuthModal(true)}
            onSavePrompt={async (scope, val) => {
              await client.req('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ scope, key: 'system_prompt', value: val }),
              });
              if (scope === 'global') setGlobalSystemPrompt(val);
              else setWorkspaceSystemPrompt(val);
            }}
            onChangeAppearance={async (key, val) => {
              if (key === 'font_mode') {
                document.documentElement.setAttribute('data-font', val);
                setFontMode(val as 'sans' | 'serif' | 'mono');
              }
              if (key === 'font_size') {
                document.documentElement.style.setProperty('--prose-size', val);
                setFontSize(val);
              }
              if (key === 'reduced_motion') {
                document.documentElement.setAttribute('data-reduced-motion', val);
                setReducedMotion(val === 'true');
              }
              await client.req('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ scope: 'global', key, value: val }),
              });
            }}
          />
        )}
      </main>

      {showGoogleAuthModal && client && (
        <GoogleAuthModal
          client={client}
          status={googleAuthStatus}
          onStatusChange={setGoogleAuthStatus}
          onClose={() => setShowGoogleAuthModal(false)}
        />
      )}

      {showOnboarding && (
        <div className="modal-backdrop" role="dialog" aria-label="Birinchi ochilish">
          <div className="modal-dialog">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <img src="/brand/gemini-bots-logo.png" alt="Gemini Bots" className="brand-logo" />
              <h2 style={{ margin: 0 }}>Gemini Bots studiyasiga xush kelibsiz</h2>
            </div>
            <p style={{ color: 'var(--text-muted)' }}>
              Ishlash uchun ikki yo&apos;ldan birini tanlang. Loyiha papkasini keyinroq ham tanlashingiz mumkin.
            </p>
            <div className="grid-2" style={{ marginTop: 14 }}>
              <div className="panel-card">
                <strong>1. Google bilan kirish</strong>
                <p style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Bir bosishda Google akkauntingizni ulang.
                </p>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => {
                    localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                    setShowOnboarding(false);
                    setShowGoogleAuthModal(true);
                  }}
                >
                  Google bilan kirish
                </button>
              </div>
              <div className="panel-card">
                <strong>2. O&apos;z API kalitim (BYOK)</strong>
                <p style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  OpenRouter, NVIDIA NIM, mahalliy Ollama yoki shaxsiy endpoint qo&apos;shish.
                </p>
                <button
                  type="button"
                  className="pill-btn primary"
                  onClick={() => {
                    localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                    setShowOnboarding(false);
                    setView('models');
                  }}
                >
                  Provider sozlash
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
              <button
                type="button"
                className="pill-btn"
                onClick={() => {
                  localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                  setShowOnboarding(false);
                }}
              >
                Oflayn / keyinroq
              </button>
            </div>
          </div>
        </div>
      )}

      {showContextModal && contextBreakdown && (
        <div className="modal-backdrop" role="dialog" aria-label="Kontekst tafsilotlari">
          <div className="modal-dialog">
            <h3 style={{ marginTop: 0 }}>Kontekst o&apos;lchagich tafsilotlari</h3>
            <p style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{contextBreakdown.note}</p>
            <div className="num-tabular" style={{ display: 'grid', gap: 6, fontSize: 13 }}>
              <div>System prompt: <strong>{contextBreakdown.system_prompt_tokens}</strong></div>
              <div>Suhbat tarixi: <strong>{contextBreakdown.conversation_tokens}</strong></div>
              <div>Skill metadata: <strong>{contextBreakdown.skill_metadata_tokens}</strong></div>
              <div>Tool sxemalari: <strong>{contextBreakdown.tool_schema_tokens}</strong></div>
              <div>Biriktirilgan fayllar: <strong>{contextBreakdown.attachment_tokens}</strong></div>
              <div>Jami keyingi so&apos;rov: <strong>{contextBreakdown.next_request_total}</strong></div>
              {contextBreakdown.remaining_tokens !== null && (
                <div>Qolgan bo&apos;sh joy: <strong>{contextBreakdown.remaining_tokens.toLocaleString()}</strong></div>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button
                type="button"
                className="pill-btn"
                onClick={async () => {
                  if (!client) return;
                  await client.req('/api/context/compact', {
                    method: 'POST',
                    body: JSON.stringify({
                      conversation_id: activeConvId,
                      turns: messages.map((m) => ({
                        id: m.id,
                        role: m.role,
                        content: m.content,
                        tool_call_id: null,
                        has_pending_tool_call: false,
                      })),
                      changed_files: [],
                      last_test: null,
                    }),
                  });
                  setShowContextModal(false);
                }}
              >
                Kontekstni ixchamlash (Compact)
              </button>
              <button type="button" className="pill-btn primary" onClick={() => setShowContextModal(false)}>
                Yopish
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

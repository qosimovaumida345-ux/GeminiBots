import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  CalendarClock,
  Cpu,
  FolderOpen,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Puzzle,
  Send,
  Settings,
  Square,
  ChevronDown,
  ChevronRight,
  Gauge,
} from 'lucide-react';
import {
  detectRuntimeConnection,
  RuntimeApiClient,
  type ApprovalRequestPayload,
  type BotProfile,
  type ChatMessage,
  type ContextBreakdown,
  type ExecutionMode,
  type ModelMetadata,
  type PermissionProfile,
  type ProviderConfig,
  type RunEvent,
} from './lib/runtime';
import { renderSafeMarkdown } from './lib/markdown';
import { ApprovalCard } from './components/ApprovalCard';
import { FolderTreeViewer } from './components/FolderTreeViewer';
import { BotsView, ExtensionsView, ModelsView, SchedulesView } from './components/SecondaryViews';
import { SettingsView } from './components/SettingsView';

type ActiveView = 'chat' | 'bots' | 'models' | 'extensions' | 'schedules' | 'settings';

export function App() {
  const [client, setClient] = useState<RuntimeApiClient | null>(null);
  const [view, setView] = useState<ActiveView>('chat');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [fontMode, setFontMode] = useState<'sans' | 'serif'>('sans');
  const [reducedMotion, setReducedMotion] = useState(false);

  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelMetadata[]>([]);
  const [bots, setBots] = useState<BotProfile[]>([]);
  const [conversations, setConversations] = useState<any[]>([]);
  const [activeConvId, setActiveConvId] = useState<string>('conv_default');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draftByConv, setDraftByConv] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<{ name: string; size: number; text: string }[]>([]);

  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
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
  const [pendingApproval, setPendingApproval] = useState<ApprovalRequestPayload | null>(null);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showContextModal, setShowContextModal] = useState(false);
  const [contextBreakdown, setContextBreakdown] = useState<ContextBreakdown | null>(null);
  const [isComposingIme, setIsComposingIme] = useState(false);

  const unsubSseRef = useRef<(() => void) | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentDraft = draftByConv[activeConvId] ?? '';
  const setCurrentDraft = (val: string) =>
    setDraftByConv((prev) => ({ ...prev, [activeConvId]: val }));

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
    const [provRes, modRes, botRes, convRes, setRes] = await Promise.all([
      api.req<{ providers: ProviderConfig[] }>('/api/providers'),
      api.req<{ models: ModelMetadata[] }>('/api/models'),
      api.req<{ bots: BotProfile[] }>('/api/bots'),
      api.req<{ conversations: any[] }>('/api/conversations'),
      api.req<{ settings: Record<string, { value: string }> }>('/api/settings?scope=global'),
    ]);

    setProviders(provRes.providers);
    setModels(modRes.models);
    setBots(botRes.bots);
    setConversations(convRes.conversations);

    const gSys = setRes.settings?.system_prompt?.value || '';
    const th = (setRes.settings?.theme?.value as 'light' | 'dark') || 'light';
    const fm = (setRes.settings?.font_mode?.value as 'sans' | 'serif') || 'sans';
    const rm = setRes.settings?.reduced_motion?.value === 'true';
    setGlobalSystemPrompt(gSys);
    setTheme(th);
    setFontMode(fm);
    setReducedMotion(rm);

    if (modRes.models.length > 0) {
      setSelectedProviderId(modRes.models[0].provider_id);
      setSelectedModelId(modRes.models[0].id);
    }

    const hasAnyConfiguredKey = provRes.providers.some((p) => p.has_key);
    if (!hasAnyConfiguredKey && !localStorage.getItem('gemini_bots_onboarding_dismissed')) {
      setShowOnboarding(true);
    }
  };

  useEffect(() => {
    bootStudio().catch((e) => setRunStatusText(`Runtime ulanish xatosi: ${e.message}`));
    return () => {
      unsubSseRef.current?.();
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-font', fontMode);
    document.documentElement.setAttribute('data-reduced-motion', String(reducedMotion));
  }, [theme, fontMode, reducedMotion]);

  const activeModelMeta = useMemo(
    () => models.find((m) => m.id === selectedModelId && m.provider_id === selectedProviderId) || null,
    [models, selectedModelId, selectedProviderId],
  );

  // Recalculate context breakdown reactively
  useEffect(() => {
    if (!client) return;
    const convText = messages.map((m) => m.content).join('\n');
    const attText = attachments.map((a) => a.text).join('\n');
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
          tool_schemas_text: 'folder_tree grep_text read_file_range apply_patch terminal_exec',
          attachments_text: attText,
          tool_results_text: '',
        }),
      })
      .then((r) => setContextBreakdown(r.breakdown))
      .catch(() => {});
  }, [client, messages, attachments, selectedModelId, activeModelMeta, globalSystemPrompt, workspaceSystemPrompt]);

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
      chosenPath = window.prompt('Loyiha papkasining to‘liq yo‘lini kiriting:', workspaceRoot || 'C:\\Users\\user\\Desktop\\Gemini Bots');
    }
    if (!chosenPath) return;
    const res = await client.req<{ root_path: string }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ root_path: chosenPath }),
    });
    setWorkspaceRoot(res.root_path);
    const wsSet = await client.req<{ settings: Record<string, { value: string }> }>(
      `/api/settings?scope=${encodeURIComponent(`workspace:${res.root_path}`)}`,
    );
    setWorkspaceSystemPrompt(wsSet.settings?.system_prompt?.value || '');
  };

  const handleAttachFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    Array.from(files).forEach((f) => {
      const reader = new FileReader();
      reader.onload = () => {
        setAttachments((prev) => [
          ...prev,
          { name: f.name, size: f.size, text: String(reader.result || '') },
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
    const sentAtts = attachments.map((a) => ({ name: a.name, size: a.size }));
    setAttachments([]);

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: promptText,
      attachments: sentAtts,
    };
    setMessages((prev) => [...prev, userMsg]);
    setRunStatusState('running');
    setRunStatusText('So‘rov yuborilmoqda...');

    try {
      const res = await client.req<{
        run_id: string;
        status: string;
        content: string;
        reasoning_summary?: string | null;
        pending_approval?: ApprovalRequestPayload | null;
      }>('/api/runs', {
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
        }),
      });

      setActiveRunId(res.run_id);
      unsubSseRef.current?.();
      unsubSseRef.current = client.subscribeRunEvents(res.run_id, 0, (ev: RunEvent) => {
        setRunStatusText(ev.summary);
        if (ev.kind === 'run_failed') setRunStatusState('error');
        if (ev.kind === 'approval_required') setRunStatusState('waiting');
      });

      if (res.pending_approval) {
        setPendingApproval(res.pending_approval);
        setRunStatusState('waiting');
        setRunStatusText(`Tasdiq kutmoqda: ${res.pending_approval.tool_name}`);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `a_${Date.now()}`,
            role: 'assistant',
            content: res.content || '',
            reasoning_summary: res.reasoning_summary,
          },
        ]);
        setRunStatusState('idle');
        setRunStatusText('');
        setActiveRunId(null);
      }
    } catch (err: any) {
      setRunStatusState('error');
      setRunStatusText(`Xato: ${err.message}`);
      setActiveRunId(null);
    }
  };

  const handleStop = async () => {
    if (!client || !activeRunId) return;
    await client.req(`/api/runs/${activeRunId}/cancel`, { method: 'POST' });
    setActiveRunId(null);
    setRunStatusState('idle');
    setRunStatusText('Bekor qilindi');
  };

  const handleApprovalDecision = async (approve: boolean) => {
    if (!client || !pendingApproval) return;
    try {
      const res = await client.req<{ execution_output?: string }>(`/api/approvals/${pendingApproval.id}`, {
        method: 'POST',
        body: JSON.stringify({
          approve,
          approval_hash: pendingApproval.approval_hash,
          workspace_root: pendingApproval.workspace_root,
        }),
      });
      setPendingApproval(null);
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
    setView('chat');
  };

  const isHomeEmpty = view === 'chat' && messages.length === 0 && !pendingApproval;

  return (
    <div className="studio-shell">
      <aside className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`} aria-label="Asosiy navigatsiya">
        <div className="brand-row">
          {sidebarOpen && (
            <div className="brand-id">
              <img src="/brand/gemini-bots-logo.png" alt="Gemini Bots" className="brand-logo" />
              <span>Gemini Bots</span>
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
        <button type="button" className={`nav-btn ${view === 'bots' ? 'active' : ''}`} onClick={() => setView('bots')}>
          <Bot size={16} />
          {sidebarOpen && <span>Botlarim</span>}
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
          <div style={{ flex: 1, overflowY: 'auto', marginTop: 8, borderTop: '1px solid var(--border)', paddingTop: 8 }}>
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

        <div style={{ marginTop: 'auto' }}>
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
          <div className="topbar-group">
            <button type="button" className="pill-btn" data-testid="pick-workspace-btn" onClick={handlePickWorkspace}>
              <FolderOpen size={14} />
              <span>{workspaceRoot ? workspaceRoot.split(/[/\\]/).pop() : 'Loyiha tanlash'}</span>
            </button>

            {workspaceRoot && (
              <button
                type="button"
                className="pill-btn"
                data-testid="inspect-tree-btn"
                onClick={async () => {
                  if (!client || !workspaceRoot) return;
                  const r = await client.req<{ tree: any }>('/api/workspaces/tree', {
                    method: 'POST',
                    body: JSON.stringify({ workspace_root: workspaceRoot, max_depth: 4 }),
                  });
                  setView('chat');
                  setMessages((prev) => [
                    ...prev,
                    {
                      id: `tree_${Date.now()}`,
                      role: 'assistant',
                      content: `Tanlangan papka tuzilmasi (**${workspaceRoot}**):`,
                      folder_tree: r.tree,
                    },
                  ]);
                }}
              >
                Papka daraxti
              </button>
            )}

            <button
              type="button"
              className="pill-btn"
              data-testid="topbar-model-btn"
              onClick={() => setView('models')}
            >
              <Cpu size={14} />
              <span>{selectedModelId}</span>
            </button>
          </div>

          <div className="topbar-group">
            <button
              type="button"
              className="pill-btn"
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
          <div className={`chat-stage ${isHomeEmpty ? 'empty-stage' : ''}`}>
            <div className="reading-column">
              {isHomeEmpty ? (
                <div className="greeting-box">
                  <img src="/brand/gemini-bots-logo.png" alt="Gemini Bots" style={{ width: 52, height: 52, borderRadius: 14 }} />
                  <h1>Salom, nima quramiz?</h1>
                  <p>Oddiy savol bering yoki loyiha papkasini tanlab vazifa yuklang.</p>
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
                          <details className="panel-card" style={{ padding: '8px 12px' }}>
                            <summary style={{ cursor: 'pointer', fontSize: 12.5, color: 'var(--text-muted)' }}>
                              Fikrlash xulosasi (modeldan olingan)
                            </summary>
                            <div style={{ marginTop: 6, fontSize: 13 }}>{m.reasoning_summary}</div>
                          </details>
                        )}
                        <div
                          className="reading-prose"
                          dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(m.content, Boolean(m.streaming)) }}
                        />
                        {m.folder_tree && <FolderTreeViewer tree={m.folder_tree} />}
                      </div>
                    ),
                  )}

                  {pendingApproval && (
                    <ApprovalCard approval={pendingApproval} onDecide={handleApprovalDecision} />
                  )}

                  {runStatusText && (
                    <div className="status-strip" data-testid="runtime-status-strip">
                      {runStatusState === 'running' && <span className="pulse-dot" />}
                      <span
                        className={`badge ${
                          runStatusState === 'error' ? 'danger' : runStatusState === 'waiting' ? 'warn' : 'blue'
                        }`}
                      >
                        {runStatusState === 'error' ? 'Xato' : runStatusState === 'waiting' ? 'Kutmoqda' : 'Jarayon'}
                      </span>
                      <span>{runStatusText}</span>
                    </div>
                  )}
                </div>
              )}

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
                      style={{ height: 28, fontSize: 12 }}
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
          </div>
        )}

        {view === 'models' && client && (
          <ModelsView
            client={client}
            providers={providers}
            models={models}
            selectedProviderId={selectedProviderId}
            selectedModelId={selectedModelId}
            onSelectModel={(pid, mid) => {
              setSelectedProviderId(pid);
              setSelectedModelId(mid);
              setView('chat');
            }}
            onReload={() => loadInitialData(client)}
          />
        )}

        {view === 'bots' && client && (
          <BotsView client={client} bots={bots} onReload={() => loadInitialData(client)} />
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
            theme={theme}
            fontMode={fontMode}
            reducedMotion={reducedMotion}
            onSavePrompt={async (scope, val) => {
              await client.req('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ scope, key: 'system_prompt', value: val }),
              });
              if (scope === 'global') setGlobalSystemPrompt(val);
              else setWorkspaceSystemPrompt(val);
            }}
            onChangeAppearance={async (key, val) => {
              if (key === 'theme') setTheme(val as 'light' | 'dark');
              if (key === 'font_mode') setFontMode(val as 'sans' | 'serif');
              if (key === 'reduced_motion') setReducedMotion(val === 'true');
              await client.req('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ scope: 'global', key, value: val }),
              });
            }}
          />
        )}
      </main>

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
                <strong>1. Studio obunasi</strong>
                <p style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Boshqariladigan modellar, bulut jadvali va sandbox bilan tizimga kirish.
                </p>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => {
                    localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                    setShowOnboarding(false);
                    setView('settings');
                  }}
                >
                  Sozlamalarda ulash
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
            <div style={{ display: 'grid', gap: 6, fontSize: 13 }}>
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

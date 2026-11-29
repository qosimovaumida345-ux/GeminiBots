import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  Bot,
  CalendarClock,
  ChevronDown,
  Code2,
  Cpu,
  ExternalLink,
  FolderOpen,
  Gauge,
  Globe,
  Image as ImageIcon,
  Lock,
  MessageSquarePlus,
  Mic,
  MicOff,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Plus,
  Puzzle,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  detectRuntimeConnection,
  formatModelDisplayName,
  getPetWindowVisible,
  isTauriEnvironment,
  RuntimeApiClient,
  setPetWindowVisible,
  type ApprovalRequestPayload,
  type BotComputerState,
  type BotProfile,
  type ChatMessage,
  type CloudAccountInfo,
  type ContextBreakdown,
  type ExecutionMode,
  type FolderTreeNode,
  type ModelMetadata,
  type PermissionProfile,
  type ProviderConfig,
  type RunEvent,
  type SearchCitation,
  type WorkerReportItem,
} from './lib/runtime';
import {
  playVoiceDataUrl,
  startVoiceCapture,
  stopActiveAudio,
  type ActiveVoiceCapture,
} from './lib/voiceRecorder';
import { BotDesktopPanel } from './components/BotDesktopPanel';
import { ChatMinimapRail } from './components/ChatMinimapRail';
import { renderSafeMarkdown, splitBotMentions } from './lib/markdown';
import { ApprovalCard } from './components/ApprovalCard';
import { FolderTreeViewer } from './components/FolderTreeViewer';
import { ActivityVisualizer } from './components/ActivityVisualizer';
import { ThinkingDrawer } from './components/ThinkingDrawer';
import { LivePlanAndSubagents, type PlanStepItem, type SubagentLaneItem } from './components/LivePlanAndSubagents';
import {
  GeminiBot3D,
  getDefaultAvatarForBot,
  normalizeBotFinish,
  type BotAvatarConfig,
  type BotMood,
} from './components/GeminiBot3D';
import { BotStudioView } from './components/BotStudioView';
import { GoogleAuthModal, type GoogleAuthStatus } from './components/GoogleAuthModal';
import { ModelsStudioView, type ModelPreference } from './components/ModelsStudioView';
import { WorkspaceCodePanel, type ChangedFileEntry } from './components/WorkspaceCodePanel';
import { ExtensionsView, SchedulesView } from './components/SecondaryViews';
import { SettingsView } from './components/SettingsView';
import { StudioSelect } from './components/StudioSelect';
import { ProjectFolderModal } from './components/ProjectFolderModal';
import { WindowTitleBar } from './components/WindowTitleBar';

type ActiveView = 'chat' | 'bots' | 'models' | 'extensions' | 'schedules' | 'settings';

interface DraftAttachment {
  name: string;
  size: number;
  content: string;
  kind: 'image' | 'file';
  mime_type: string;
}

const EMPTY_ATTACHMENTS: DraftAttachment[] = [];

const SLASH_COMMANDS = [
  { cmd: '/plan', title: 'Plan Mode', desc: 'Switch to Plan Only (no edits, structured step plan)' },
  { cmd: '/goal', title: 'Goal Mode', desc: 'Autonomous multi-step goal loop with live checklist & verification' },
  { cmd: '/boost', title: 'Boost Mode', desc: 'Extended deep reasoning, edge-case audit, and full verification' },
  { cmd: '/teamwork', title: 'Teamwork Mode', desc: 'Ping & assign specialized Studio bots and collect their reports' },
  { cmd: '/swarm', title: 'Swarm Mode', desc: 'Launch parallel worker lanes simultaneously and synthesize findings' },
  { cmd: '/browser', title: 'Browser Mode', desc: 'Launch Playwright web automation & DOM inspection workflow' },
  { cmd: '/computer', title: 'Bot Computer', desc: 'Enable dual-model Computer Use (Blue plan -> Rainbow execute) or toggle viewer' },
  { cmd: '/execute', title: 'Execute Mode', desc: 'Switch execution mode back to Execute' },
  { cmd: '/full', title: 'Full Access', desc: 'Grant Full Access permission profile immediately' },
  { cmd: '/auto', title: 'Auto Approve', desc: 'Grant Auto Approve permission profile immediately' },
  { cmd: '/ask', title: 'Ask Every Time', desc: 'Require explicit approval before tool mutations' },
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
  const modelPopoverRef = useRef<HTMLDivElement | null>(null);

  const [bots, setBots] = useState<BotProfile[]>([]);
  const [avatarMap, setAvatarMap] = useState<Record<string, BotAvatarConfig>>({});
  const [googleAuthStatus, setGoogleAuthStatus] = useState<GoogleAuthStatus | null>(null);
  const [cloudAccount, setCloudAccount] = useState<CloudAccountInfo | null>(null);
  const [showGoogleAuthModal, setShowGoogleAuthModal] = useState(false);
  const [sidebarAvatarFailed, setSidebarAvatarFailed] = useState(false);

  const [conversations, setConversations] = useState<any[]>([]);
  const [activeConvId, setActiveConvId] = useState<string>('conv_default');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draftByConv, setDraftByConv] = useState<Record<string, string>>({});
  const [attachmentsByConv, setAttachmentsByConv] = useState<Record<string, DraftAttachment[]>>({});

  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  const [recentWorkspaces, setRecentWorkspaces] = useState<{ id?: string; name?: string; root_path: string }[]>([]);
  const [showProjectModal, setShowProjectModal] = useState(false);
  const [workspaceTree, setWorkspaceTree] = useState<FolderTreeNode | null>(null);
  const [codePanelOpen, setCodePanelOpen] = useState(false);
  const [activeCodeFile, setActiveCodeFile] = useState<string | null>(null);
  const [changedFiles, setChangedFiles] = useState<Record<string, ChangedFileEntry>>({});
  const [aiHighlightRange, setAiHighlightRange] = useState<{ start: number; end: number } | null>(null);

  const [selectedBotId, setSelectedBotId] = useState<string>('bot_koordinator');
  const [selectedProviderId, setSelectedProviderId] = useState<string>('gemini_studio');
  const [selectedModelId, setSelectedModelId] = useState<string>('gemini-4-ultra');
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
  const [dragOverComposer, setDragOverComposer] = useState(false);

  const [chatFilter, setChatFilter] = useState<'active' | 'archived'>('active');
  const [confirmDeleteConv, setConfirmDeleteConv] = useState<{ id: string; title: string } | null>(null);
  const [botComputerState, setBotComputerState] = useState<BotComputerState | null>(null);
  const [computerDrawerOpen, setComputerDrawerOpen] = useState(false);
  const [botDesktopBusy, setBotDesktopBusy] = useState(false);
  const [petVisible, setPetVisible] = useState(false);
  const [goalMode, setGoalMode] = useState(false);
  const [boostMode, setBoostMode] = useState(false);
  const [teamworkMode, setTeamworkMode] = useState(false);
  const [swarmMode, setSwarmMode] = useState(false);
  const [browserMode, setBrowserMode] = useState(false);
  const [computerMode, setComputerMode] = useState(false);
  const [activeLoadedSkills, setActiveLoadedSkills] = useState<string[]>([]);
  const [activeLoadedSkillsBytes, setActiveLoadedSkillsBytes] = useState(0);
  const [installedSkills, setInstalledSkills] = useState<
    { id: string; name: string; description: string; source_scope: string; active_winner: boolean }[]
  >([]);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const newChatInFlightRef = useRef(false);

  const [voiceModel, setVoiceModel] = useState('heygen/heygen-voice-1-turbo');
  const [voiceName, setVoiceName] = useState('nadine');
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [speakingError, setSpeakingError] = useState<{ msgId: string; error: string } | null>(null);

  const unsubSseRef = useRef<(() => void) | null>(null);
  const clientRef = useRef<RuntimeApiClient | null>(null);
  const activeConvIdRef = useRef<string>('conv_default');
  const convSelectionSeqRef = useRef<number>(0);
  const speakReqIdRef = useRef<number>(0);
  const conversationsRef = useRef<any[]>([]);
  const selectConversationRef = useRef<(conv: any) => Promise<void>>(async () => {});
  const unpersistedConvsRef = useRef<Map<string, any>>(new Map());
  const pendingSendConvIdsRef = useRef<Set<string>>(new Set());
  const inFlightCreateRunRef = useRef<Record<string, Promise<void>>>({});
  const [sendingConvIdState, setSendingConvIdState] = useState<string | null>(null);
  const happyTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const activeCaptureRef = useRef<ActiveVoiceCapture | null>(null);
  const voiceModelRef = useRef('heygen/heygen-voice-1-turbo');
  const voiceNameRef = useRef('nadine');

  useEffect(() => {
    activeConvIdRef.current = activeConvId;
  }, [activeConvId]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  const attachments = useMemo(
    () => attachmentsByConv[activeConvId] ?? EMPTY_ATTACHMENTS,
    [attachmentsByConv, activeConvId],
  );
  const setCurrentAttachments = (
    updater: DraftAttachment[] | ((prev: DraftAttachment[]) => DraftAttachment[]),
    convIdOverride?: string,
  ) => {
    const targetId = convIdOverride || activeConvIdRef.current;
    setAttachmentsByConv((prev) => {
      const current = prev[targetId] ?? [];
      const next = typeof updater === 'function' ? updater(current) : updater;
      return { ...prev, [targetId]: next };
    });
  };

  const currentDraft = draftByConv[activeConvId] ?? '';
  const setCurrentDraft = (val: string) => {
    const cid = activeConvIdRef.current;
    setDraftByConv((prev) => ({ ...prev, [cid]: val }));
  };

  const refreshConversations = async (apiClient = clientRef.current) => {
    if (!apiClient) return;
    try {
      const convRes = await apiClient.listConversations();
      const serverList = Array.isArray(convRes.conversations) ? convRes.conversations : [];
      const serverIds = new Set(serverList.map((c: any) => c.id));
      const extras: any[] = [];
      unpersistedConvsRef.current.forEach((optConv, cid) => {
        if (!serverIds.has(cid)) {
          extras.push(optConv);
        } else {
          unpersistedConvsRef.current.delete(cid);
        }
      });
      setConversations([...extras, ...serverList]);
    } catch {}
  };

  const refreshCloudAccount = async (apiClient = clientRef.current) => {
    if (!apiClient) return;
    const [accRes, authRes] = await Promise.allSettled([
      apiClient.getCloudAccount(),
      apiClient.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status'),
    ]);
    if (accRes.status === 'fulfilled' && accRes.value) {
      setCloudAccount(accRes.value);
    }
    if (authRes.status === 'fulfilled' && authRes.value?.auth) {
      setGoogleAuthStatus(authRes.value.auth);
    }
  };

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
    clientRef.current = api;
    setClient(api);
    await loadInitialData(api);
  };

  const loadInitialData = async (api: RuntimeApiClient) => {
    const [provRes, modRes, botRes, convRes, setRes, authRes, wsRes, compRes, skRes, cloudRes] = await Promise.all([
      api.req<{ providers: ProviderConfig[] }>('/api/providers'),
      api.req<{ models: ModelMetadata[] }>('/api/models'),
      api.req<{ bots: BotProfile[] }>('/api/bots'),
      api.req<{ conversations: any[] }>('/api/conversations'),
      api.req<{ settings: Record<string, { value: string }> }>('/api/settings?scope=global'),
      api.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status').catch(() => ({ auth: null })),
      api.req<{ workspaces: { id?: string; name?: string; root_path: string }[] }>('/api/workspaces').catch(() => ({ workspaces: [] })),
      api.getComputerState().catch(() => ({ state: null })),
      api.req<{ skills: any[] }>('/api/skills').catch(() => ({ skills: [] })),
      api.getCloudAccount().catch(() => null),
    ]);

    setProviders(provRes.providers);
    setModels(modRes.models);
    setBots(botRes.bots);
    setConversations(convRes.conversations);
    setRecentWorkspaces(wsRes.workspaces || []);
    setInstalledSkills((skRes.skills || []).filter((s) => s.active_winner));
    if (cloudRes) {
      setCloudAccount(cloudRes);
    }
    if (compRes?.state) {
      setBotComputerState(compRes.state);
      if (compRes.state.active) {
        setComputerDrawerOpen(true);
      }
    }
    if (authRes?.auth) {
      setGoogleAuthStatus(authRes.auth);
      setSidebarAvatarFailed(false);
    }

    const parsedAvatars: Record<string, BotAvatarConfig> = {};
    const parsedModelPrefs: Record<string, ModelPreference> = {};
    for (const [k, entry] of Object.entries(setRes.settings || {})) {
      if (k.startsWith('bot_avatar:') && entry?.value) {
        try {
          const raw = JSON.parse(entry.value);
          parsedAvatars[k.slice('bot_avatar:'.length)] = {
            shape: raw.shape,
            finish: normalizeBotFinish(raw.finish),
          };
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
    const vm = setRes.settings?.voice_model?.value || 'heygen/heygen-voice-1-turbo';
    const vn = setRes.settings?.voice_name?.value || 'nadine';
    setGlobalSystemPrompt(gSys);
    setFontMode(fm);
    setFontSize(fs);
    setReducedMotion(rm);
    setVoiceModel(vm);
    setVoiceName(vn);
    voiceModelRef.current = vm;
    voiceNameRef.current = vn;

    const currentStillExists = modRes.models.some(
      (m) => m.provider_id === selectedProviderId && m.id === selectedModelId,
    );
    if (!currentStillExists) {
      const studioDefault =
        modRes.models.find((m) => m.provider_id === 'gemini_studio' && m.id === 'gemini-4-ultra') ||
        modRes.models.find((m) => m.provider_id === 'gemini_studio') ||
        modRes.models[0];
      if (studioDefault) {
        setSelectedProviderId(studioDefault.provider_id);
        setSelectedModelId(studioDefault.id);
      }
    }

    const isGoogleSignedIn = Boolean(authRes?.auth?.signed_in);
    if (!isGoogleSignedIn && !localStorage.getItem('gemini_bots_onboarding_dismissed')) {
      setShowOnboarding(true);
    }
  };

  useEffect(() => {
    setSidebarAvatarFailed(false);
  }, [googleAuthStatus?.user?.picture]);

  useEffect(() => {
    if (!client) return;
    if (view === 'chat') {
      const q = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
      client
        .req<{ skills: any[] }>(`/api/skills${q}`)
        .then((skRes) => {
          setInstalledSkills((skRes.skills || []).filter((s) => s.active_winner));
        })
        .catch(() => {});
    } else if (view === 'settings') {
      void refreshCloudAccount(client);
    }
  }, [client, view, workspaceRoot]);

  useEffect(() => {
    if (!showModelPopover) return;
    const onDown = (e: MouseEvent) => {
      if (modelPopoverRef.current && !modelPopoverRef.current.contains(e.target as Node)) {
        setShowModelPopover(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowModelPopover(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showModelPopover]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'dark');
    bootStudio().catch((e) => setRunStatusText(`Runtime connection error: ${e.message}`));
    getPetWindowVisible().then(setPetVisible).catch(() => {});
    let unlistenPet: (() => void) | null = null;
    if (isTauriEnvironment()) {
      import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<string | { conversation_id?: string | null } | null>('pet-open-conversation', async (ev) => {
            setView('chat');
            const raw = ev.payload;
            const convId = typeof raw === 'string' ? raw : raw?.conversation_id ?? null;
            if (!convId) return;
            let targetConv = conversationsRef.current.find((c) => c.id === convId);
            const api = clientRef.current;
            if (!targetConv && api) {
              try {
                const convRes = await api.listConversations();
                const list = Array.isArray(convRes.conversations) ? convRes.conversations : [];
                targetConv = list.find((c: any) => c.id === convId);
              } catch {}
            }
            await selectConversationRef.current(targetConv || { id: convId });
          })
        )
        .then((fn) => {
          unlistenPet = fn;
        })
        .catch(() => {});
    }
    return () => {
      unsubSseRef.current?.();
      unlistenPet?.();
      stopActiveAudio();
      if (activeCaptureRef.current) {
        void activeCaptureRef.current.stop().catch(() => {});
        activeCaptureRef.current = null;
      }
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

  const gemini4Models = useMemo(
    () => models.filter((m) => m.provider_id === 'gemini_studio'),
    [models],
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
      if (last && (last.kind === 'tool_started' || last.kind === 'subagent_started' || last.kind === 'vision_analyzing')) {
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
    const attText = attachments
      .map((a) => (a.kind === 'image' ? `[Image: ${a.name}]` : a.content.slice(0, 6000)))
      .join('\n');
    const skillsPlaceholderLen = Math.max(
      activeLoadedSkillsBytes,
      activeLoadedSkills.length * 160,
    );
    client
      .req<{ breakdown: ContextBreakdown }>('/api/context/breakdown', {
        method: 'POST',
        body: JSON.stringify({
          model_id: selectedModelId,
          context_limit: activeModelMeta?.context_length ?? 1048576,
          reserved_output_tokens: 8000,
          system_prompt: `${globalSystemPrompt}\n${workspaceSystemPrompt}`,
          conversation_text: convText,
          skill_metadata_text: 'x'.repeat(skillsPlaceholderLen),
          tool_schemas_text: '20 agent tools',
          attachments_text: attText,
          tool_results_text: '',
        }),
      })
      .then((r) => setContextBreakdown(r.breakdown))
      .catch(() => {});
  }, [client, messages, attachments, selectedModelId, activeModelMeta, globalSystemPrompt, workspaceSystemPrompt, activeLoadedSkills, activeLoadedSkillsBytes]);

  const syncConvMeta = async (
    api: RuntimeApiClient,
    convId: string,
    patch: { workspace_root?: string | null; provider_id?: string; model_id?: string; bot_id?: string },
  ) => {
    await api
      .req(`/api/conversations/${convId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
      .catch(() => {});
    setConversations((prev) =>
      prev.map((c) => (c.id === convId ? { ...c, ...patch } : c)),
    );
  };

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

  const applyWorkspacePath = async (chosenPath: string) => {
    if (!client) return;
    const res = await client.req<{ root_path: string; name: string }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ root_path: chosenPath }),
    });
    setWorkspaceRoot(res.root_path);
    setRecentWorkspaces((prev) => [
      { name: res.name, root_path: res.root_path },
      ...prev.filter((w) => w.root_path !== res.root_path),
    ]);
    const [wsSet] = await Promise.all([
      client.req<{ settings: Record<string, { value: string }> }>(
        `/api/settings?scope=${encodeURIComponent(`workspace:${res.root_path}`)}`,
      ),
      refreshWorkspaceTree(client, res.root_path),
      syncConvMeta(client, activeConvId, { workspace_root: res.root_path }),
    ]);
    setWorkspaceSystemPrompt(wsSet.settings?.system_prompt?.value || '');
    setCodePanelOpen(true);
    setView('chat');
  };

  const handlePickWorkspace = () => {
    if (!client) return;
    setShowProjectModal(true);
  };

  const processAttachedFiles = (files: FileList | File[]) => {
    const targetConvId = activeConvIdRef.current;
    Array.from(files).forEach((f) => {
      const isImage =
        f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name);
      const reader = new FileReader();
      reader.onload = () => {
        setCurrentAttachments(
          (prev) => [
            ...prev,
            {
              name: f.name || `image-${Date.now()}.png`,
              size: f.size,
              kind: isImage ? 'image' : 'file',
              mime_type: f.type || (isImage ? 'image/png' : 'text/plain'),
              content: String(reader.result || ''),
            },
          ],
          targetConvId,
        );
      };
      if (isImage) {
        reader.readAsDataURL(f);
      } else {
        reader.readAsText(f);
      }
    });
  };

  const handleAttachFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) processAttachedFiles(e.target.files);
    e.target.value = '';
  };

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      processAttachedFiles(pastedImages);
    }
  };

  const attachRunStream = (
    apiClient: RuntimeApiClient,
    runId: string,
    targetConvId: string,
    streamMsgId: string,
    lastSeq = 0,
    wsRootSnapshot: string | null = workspaceRoot,
  ) => {
    unsubSseRef.current?.();
    unsubSseRef.current = apiClient.subscribeRunEvents(runId, lastSeq, (ev: RunEvent) => {
      if (activeConvIdRef.current !== targetConvId) {
        return;
      }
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
      } else if (ev.kind === 'web_search_results' && Array.isArray(ev.payload?.citations)) {
        const incoming = ev.payload.citations as SearchCitation[];
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== streamMsgId) return m;
            const existing = m.citations || [];
            const seen = new Set(existing.map((c) => c.canonical_url));
            const merged = [...existing];
            for (const cit of incoming) {
              if (!seen.has(cit.canonical_url)) {
                seen.add(cit.canonical_url);
                merged.push(cit);
              }
            }
            return { ...m, citations: merged };
          }),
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
        if (wsRootSnapshot) void refreshWorkspaceTree(apiClient, wsRootSnapshot);
      } else if (ev.kind === 'file_deleted' && ev.payload?.path) {
        const fp = String(ev.payload.path);
        setChangedFiles((prev) => {
          const copy = { ...prev };
          delete copy[fp];
          return copy;
        });
        if (wsRootSnapshot) void refreshWorkspaceTree(apiClient, wsRootSnapshot);
      } else if (ev.kind === 'plan_updated' && Array.isArray(ev.payload?.steps)) {
        setLivePlanSteps(ev.payload.steps as PlanStepItem[]);
      } else if (ev.kind === 'subagent_started') {
        const tid = String(ev.payload?.task_id || ev.seq);
        const bSlug = String(ev.payload?.bot_slug || 'worker');
        const bName = ev.payload?.bot_name ? String(ev.payload.bot_name) : bSlug;
        const goalStr = String(ev.payload?.delegated_goal || ev.payload?.goal || '');
        setLiveSubagents((prev) => [
          ...prev.filter((s) => s.task_id !== tid),
          {
            task_id: tid,
            bot_id: ev.payload?.bot_id ? String(ev.payload.bot_id) : null,
            bot_slug: bSlug,
            bot_name: bName,
            caller_bot_id: ev.payload?.caller_bot_id ? String(ev.payload.caller_bot_id) : null,
            caller_bot_name: ev.payload?.caller_bot_name ? String(ev.payload.caller_bot_name) : null,
            delegated_goal: goalStr,
            goal: goalStr,
            joined_notice: ev.payload?.joined_notice ? String(ev.payload.joined_notice) : `${bName} joined the conversation`,
            status: 'running',
          },
        ]);
      } else if (ev.kind === 'subagent_completed') {
        const tid = String(ev.payload?.task_id || '');
        const repText = ev.payload?.report ? String(ev.payload.report) : undefined;
        const bSlug = String(ev.payload?.bot_slug || 'worker');
        const bName = ev.payload?.bot_name ? String(ev.payload.bot_name) : undefined;
        const goalStr = String(ev.payload?.delegated_goal || ev.payload?.goal || '');
        const callerId = ev.payload?.caller_bot_id ? String(ev.payload.caller_bot_id) : null;
        const callerName = ev.payload?.caller_bot_name ? String(ev.payload.caller_bot_name) : null;
        const joinedNotice = ev.payload?.joined_notice
          ? String(ev.payload.joined_notice)
          : `${bName || bSlug} joined the conversation`;
        setLiveSubagents((prev) =>
          prev.map((s) =>
            s.task_id === tid
              ? {
                  ...s,
                  status: 'completed',
                  bot_name: bName || s.bot_name,
                  caller_bot_id: callerId ?? s.caller_bot_id,
                  caller_bot_name: callerName ?? s.caller_bot_name,
                  delegated_goal: goalStr || s.delegated_goal,
                  goal: goalStr || s.goal,
                  joined_notice: joinedNotice || s.joined_notice,
                  evidence_count: Number(ev.payload?.evidence_count ?? 0),
                  report: repText,
                }
              : s,
          ),
        );
        const wReport: WorkerReportItem = {
          task_id: tid,
          bot_id: ev.payload?.bot_id ? String(ev.payload.bot_id) : null,
          bot_slug: bSlug,
          bot_name: bName || bSlug,
          caller_bot_id: callerId,
          caller_bot_name: callerName,
          delegated_goal: goalStr,
          goal: goalStr,
          joined_notice: joinedNotice,
          status: 'completed',
          report: repText,
          evidence_count: Number(ev.payload?.evidence_count ?? 0),
        };
        setMessages((prev) =>
          prev.map((m) =>
            m.id === streamMsgId
              ? {
                  ...m,
                  worker_reports: [
                    ...(m.worker_reports || []).filter((r) => r.task_id !== tid),
                    wReport,
                  ],
                }
              : m,
          ),
        );
      } else if (ev.kind === 'tool_started' || ev.kind === 'tool_completed') {
        setPendingApproval((curr) =>
          curr && (!ev.tool_call_id || curr.tool_call_id === ev.tool_call_id) ? null : curr,
        );
        setRunStatusState((curr) => (curr === 'waiting' ? 'running' : curr));
      } else if (ev.kind === 'computer_updated') {
        const gm = String(ev.payload?.glow_mode || '');
        if (gm === 'blue' || gm === 'rainbow') {
          setComputerDrawerOpen(true);
        }
        void apiClient.getComputerState().then((r) => setBotComputerState(r.state)).catch(() => {});
      } else if (ev.kind === 'policy_updated') {
        setRunStatusText(ev.summary);
        const nextPerm = String(ev.payload?.permission_profile || '');
        if (nextPerm === 'auto_approve' || nextPerm === 'full_access') {
          setPendingApproval(null);
          setRunStatusState('running');
        }
      } else if (ev.kind === 'skills_loaded') {
        setRunStatusText(ev.summary);
        const loaded = Array.isArray(ev.payload?.skills)
          ? (ev.payload.skills as string[]).map((x) => String(x))
          : [];
        const skillBytes = Number(ev.payload?.skills_bytes ?? ev.payload?.bytes ?? 0);
        if (Number.isFinite(skillBytes) && skillBytes > 0) {
          setActiveLoadedSkillsBytes((prev) => prev + skillBytes);
        }
        if (loaded.length > 0) {
          setActiveLoadedSkills((prev) => Array.from(new Set([...prev, ...loaded])));
        }
      } else if (ev.kind === 'approval_required') {
        setPendingApproval(ev.payload as unknown as ApprovalRequestPayload);
        setRunStatusState('waiting');
      } else if (ev.kind === 'run_completed') {
        const finalContent = String(ev.payload?.content || '');
        const finalReason = ev.payload?.reasoning_summary ? String(ev.payload.reasoning_summary) : null;
        const finalCitations = Array.isArray(ev.payload?.citations)
          ? (ev.payload.citations as SearchCitation[])
          : undefined;
        const finalReports = Array.isArray(ev.payload?.worker_reports)
          ? (ev.payload.worker_reports as WorkerReportItem[])
          : undefined;
        setPendingApproval(null);
        setLiveSubagents([]);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === streamMsgId
              ? {
                  ...m,
                  content: finalContent || m.content,
                  reasoning_summary: finalReason || m.reasoning_summary || null,
                  citations: finalCitations && finalCitations.length > 0 ? finalCitations : m.citations,
                  worker_reports: finalReports && finalReports.length > 0 ? finalReports : m.worker_reports,
                  streaming: false,
                }
              : m,
          ),
        );
        setRunStatusState('idle');
        setRunStatusText('Task completed');
        setActiveRunId(null);
        setJustFinishedHappy(true);
        if (happyTimerRef.current) window.clearTimeout(happyTimerRef.current);
        happyTimerRef.current = window.setTimeout(() => setJustFinishedHappy(false), 3200);
        unsubSseRef.current?.();
        unsubSseRef.current = null;
        void apiClient.getComputerState().then((r) => setBotComputerState(r.state)).catch(() => {});
        void refreshConversations(apiClient);
        void refreshCloudAccount(apiClient);
        if (typeof document !== 'undefined' && document.hidden && 'Notification' in window) {
          if (Notification.permission === 'granted') {
            new Notification('Gemini Bots', {
              body: finalContent.slice(0, 140) || 'Task completed',
            });
          }
        }
      } else if (ev.kind === 'run_failed' || ev.kind === 'run_canceled') {
        setPendingApproval(null);
        setLiveSubagents([]);
        setMessages((prev) =>
          prev
            .map((m) => (m.id === streamMsgId ? { ...m, streaming: false } : m))
            .filter(
              (m) =>
                m.id !== streamMsgId ||
                Boolean(
                  m.content.trim() ||
                    m.reasoning_summary?.trim() ||
                    m.worker_reports?.length ||
                    m.citations?.length ||
                    m.folder_tree,
                ),
            ),
        );
        setRunStatusState(ev.kind === 'run_failed' ? 'error' : 'idle');
        setActiveRunId(null);
        unsubSseRef.current?.();
        unsubSseRef.current = null;
        void refreshConversations(apiClient);
        void refreshCloudAccount(apiClient);
      }
    });
  };

  const handleSend = async () => {
    const sendingConvId = activeConvIdRef.current;
    const convAttachments = attachmentsByConv[sendingConvId] ?? [];
    if (
      !client ||
      (!currentDraft.trim() && convAttachments.length === 0) ||
      activeRunId ||
      Boolean(inFlightCreateRunRef.current[sendingConvId])
    ) {
      return;
    }
    if (selectedProviderId === 'gemini_studio' && !googleAuthStatus?.signed_in) {
      setRunStatusState('error');
      setRunStatusText('Sign in with Google before running Gemini 4 models.');
      setShowGoogleAuthModal(true);
      return;
    }
    let rawPromptText = currentDraft.trim() || 'Explain the attached image(s) and help me with them.';
    let effectiveMode: ExecutionMode = executionMode;
    let effectiveGoalMode = goalMode;
    let effectiveBoostMode = boostMode;
    let effectiveTeamworkMode = teamworkMode;
    let effectiveSwarmMode = swarmMode;
    let effectiveBrowserMode = browserMode;
    let effectiveComputerMode = computerMode;
    let effectivePerm: PermissionProfile = permissionProfile;

    const lowerTrim = rawPromptText.toLowerCase();
    if (lowerTrim === '/computer') {
      setCurrentDraft('');
      setComputerMode(true);
      setExecutionMode('execute');
      await handleToggleBotComputer();
      return;
    }
    if (lowerTrim === '/full') {
      setCurrentDraft('');
      handleChangePermissionProfile('full_access');
      return;
    }
    if (lowerTrim === '/auto') {
      setCurrentDraft('');
      handleChangePermissionProfile('auto_approve');
      return;
    }
    if (lowerTrim === '/ask') {
      setCurrentDraft('');
      handleChangePermissionProfile('ask_every_time');
      return;
    }
    if (/^\/plan(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'plan_only';
      effectiveGoalMode = false;
      setExecutionMode('plan_only');
      setGoalMode(false);
      const rest = rawPromptText.replace(/^\/plan\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Switched to Plan Only mode');
        return;
      }
      rawPromptText = rest;
    } else if (/^\/goal(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      effectiveGoalMode = true;
      setExecutionMode('execute');
      setGoalMode(true);
      const rest = rawPromptText.replace(/^\/goal\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Goal Mode active — enter your goal');
        return;
      }
      rawPromptText = rest;
    } else if (/^\/boost(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      effectiveBoostMode = true;
      setExecutionMode('execute');
      setBoostMode(true);
      const rest = rawPromptText.replace(/^\/boost\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Boost Mode active — deep verification enabled');
        return;
      }
      rawPromptText = rest;
    } else if (/^\/teamwork(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      effectiveTeamworkMode = true;
      setExecutionMode('execute');
      setTeamworkMode(true);
      const rest = rawPromptText.replace(/^\/teamwork\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Teamwork Mode active — bots collaborate & report');
        return;
      }
      rawPromptText = rest;
    } else if (/^\/swarm(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      effectiveSwarmMode = true;
      setExecutionMode('execute');
      setSwarmMode(true);
      const rest = rawPromptText.replace(/^\/swarm\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Swarm Mode active — parallel multi-worker lanes');
        return;
      }
      rawPromptText = rest;
    } else if (/^\/browser(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      effectiveBrowserMode = true;
      setExecutionMode('execute');
      setBrowserMode(true);
      const rest = rawPromptText.replace(/^\/browser\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Browser Mode active — enter URL or web task');
        return;
      }
      rawPromptText = rest;
    } else if (/^\/computer\s+/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      effectiveComputerMode = true;
      setExecutionMode('execute');
      setComputerMode(true);
      rawPromptText = rawPromptText.replace(/^\/computer\s*/i, '').trim();
    } else if (/^\/execute(?:\s+|$)/i.test(rawPromptText)) {
      effectiveMode = 'execute';
      setExecutionMode('execute');
      const rest = rawPromptText.replace(/^\/execute\s*/i, '').trim();
      if (!rest) {
        setCurrentDraft('');
        setRunStatusText('Switched to Execute mode');
        return;
      }
      rawPromptText = rest;
    }

    const promptText = rawPromptText;
    setDraftByConv((prev) => ({ ...prev, [sendingConvId]: '' }));
    const sentAtts = convAttachments.map((a) => ({
      name: a.name,
      size: a.size,
      kind: a.kind,
      mime_type: a.mime_type,
      content: a.content,
    }));
    setCurrentAttachments([], sendingConvId);

    const streamMsgId = `a_stream_${Date.now()}`;
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: promptText,
      attachments: sentAtts.map((a) => ({
        name: a.name,
        size: a.size,
        kind: a.kind,
        mime_type: a.mime_type,
        preview_url: a.kind === 'image' ? a.content : undefined,
      })),
    };
    const activeBotObj = bots.find((b) => b.id === selectedBotId) || bots[0];
    const placeholderAssistant: ChatMessage = {
      id: streamMsgId,
      role: 'assistant',
      content: '',
      reasoning_summary: '',
      streaming: true,
      bot_id: activeBotObj?.id || selectedBotId,
      bot_name: activeBotObj?.name || 'Gemini',
      worker_reports: [],
      citations: [],
    };

    const immediateTitle = promptText.replace(/\s+/g, ' ').trim().slice(0, 40) || 'New Chat';
    const optimisticConv = {
      id: sendingConvId,
      title: immediateTitle,
      bot_id: selectedBotId,
      workspace_root: workspaceRoot,
      provider_id: selectedProviderId,
      model_id: selectedModelId,
      message_count: 2,
      updated_at: new Date().toISOString(),
    };
    unpersistedConvsRef.current.set(sendingConvId, optimisticConv);
    pendingSendConvIdsRef.current.add(sendingConvId);

    setMessages((prev) => [...prev, userMsg, placeholderAssistant]);
    setConversations((prev) => {
      const existing = prev.find((c) => c.id === sendingConvId);
      if (!existing) {
        return [optimisticConv, ...prev];
      }
      const updated = {
        ...existing,
        title: String(existing.title || '').trim().toLowerCase() === 'new chat' ? immediateTitle : existing.title,
        message_count: Number(existing.message_count ?? 0) + 2,
        updated_at: optimisticConv.updated_at,
      };
      return [updated, ...prev.filter((c) => c.id !== sendingConvId)];
    });
    setRunEvents([]);
    setLivePlanSteps([]);
    setLiveSubagents([]);
    setPendingApproval(null);
    setRunStatusState('running');
    setRunStatusText(effectiveGoalMode ? 'Goal Mode started...' : 'Sending request...');

    const pref = modelPrefs[selectedModelId];
    const wsRootSnapshot = workspaceRoot;
    const sendSeq = convSelectionSeqRef.current;
    setSendingConvIdState(sendingConvId);

    const createRunPromise = (async () => {
      try {
        const res = await client.req<{
          run_id: string;
          status?: string;
          conversation_id?: string;
          conversation?: any;
          user_message?: ChatMessage;
        }>('/api/runs', {
          method: 'POST',
          body: JSON.stringify({
            conversation_id: sendingConvId,
            workspace_root: wsRootSnapshot,
            bot_id: selectedBotId,
            execution_mode: effectiveMode,
            permission_profile: effectivePerm,
            provider_id: selectedProviderId,
            model_id: selectedModelId,
            user_prompt: promptText,
            attachments: sentAtts,
            async_mode: true,
            temperature: pref?.temperature ?? null,
            max_tokens: pref?.max_tokens ?? null,
            goal_mode: effectiveGoalMode,
            boost_mode: effectiveBoostMode,
            teamwork_mode: effectiveTeamworkMode,
            swarm_mode: effectiveSwarmMode,
            browser_mode: effectiveBrowserMode,
            computer_mode: effectiveComputerMode,
          }),
        });

        const resolvedConvId = res.conversation_id || sendingConvId;
        pendingSendConvIdsRef.current.delete(sendingConvId);

        if (resolvedConvId !== sendingConvId) {
          unpersistedConvsRef.current.delete(sendingConvId);
          setDraftByConv((prev) => {
            if (!(sendingConvId in prev)) return prev;
            const next = { ...prev };
            if (!next[resolvedConvId]) next[resolvedConvId] = next[sendingConvId];
            delete next[sendingConvId];
            return next;
          });
          setAttachmentsByConv((prev) => {
            if (!(sendingConvId in prev)) return prev;
            const next = { ...prev };
            if (!next[resolvedConvId]?.length) next[resolvedConvId] = next[sendingConvId];
            delete next[sendingConvId];
            return next;
          });
          if (activeConvIdRef.current === sendingConvId) {
            activeConvIdRef.current = resolvedConvId;
            setActiveConvId(resolvedConvId);
          }
        }

        if (res.conversation) {
          unpersistedConvsRef.current.set(resolvedConvId, res.conversation);
          setConversations((prev) => {
            const filtered = prev.filter((c) => c.id !== sendingConvId && c.id !== resolvedConvId);
            return [res.conversation, ...filtered];
          });
        }
        await refreshConversations(client);

        if (convSelectionSeqRef.current !== sendSeq || activeConvIdRef.current !== resolvedConvId) {
          return;
        }

        setActiveRunId(res.run_id);
        attachRunStream(client, res.run_id, resolvedConvId, streamMsgId, 0, wsRootSnapshot);
      } catch (err: any) {
        pendingSendConvIdsRef.current.delete(sendingConvId);
        unpersistedConvsRef.current.delete(sendingConvId);
        if (convSelectionSeqRef.current === sendSeq && activeConvIdRef.current === sendingConvId) {
          setMessages((prev) => prev.filter((m) => m.id !== streamMsgId));
          setRunStatusState('error');
          setRunStatusText(`Error: ${err.message}`);
          setActiveRunId(null);
        }
        void refreshConversations(client);
      } finally {
        delete inFlightCreateRunRef.current[sendingConvId];
        setSendingConvIdState((curr) => (curr === sendingConvId ? null : curr));
      }
    })();

    inFlightCreateRunRef.current[sendingConvId] = createRunPromise;
    await createRunPromise;
  };

  const handleStop = async () => {
    if (!client || !activeRunId) return;
    await client.req(`/api/runs/${activeRunId}/cancel`, { method: 'POST' }).catch(() => {});
    unsubSseRef.current?.();
    unsubSseRef.current = null;
    setActiveRunId(null);
    setPendingApproval(null);
    setLiveSubagents([]);
    setMessages((prev) =>
      prev
        .map((m) => (m.streaming ? { ...m, streaming: false } : m))
        .filter(
          (m) =>
            m.role !== 'assistant' ||
            Boolean(
              m.content.trim() ||
                m.reasoning_summary?.trim() ||
                m.worker_reports?.length ||
                m.citations?.length ||
                m.folder_tree,
            ),
        ),
    );
    setRunStatusState('idle');
    setRunStatusText('Canceled');
  };

  const handleApprovalDecision = async (approve: boolean) => {
    if (!client || !pendingApproval) return;
    const current = pendingApproval;
    setPendingApproval(null);
    setRunStatusState('running');
    setRunStatusText(approve ? 'Approved — executing...' : 'Rejected — notified agent...');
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
              ? `Approved and executed:\n\`\`\`\n${res.execution_output || 'Completed'}\n\`\`\``
              : 'Rejected by user. No files were modified on disk.',
          },
        ]);
      }
    } catch (err: any) {
      setRunStatusState('error');
      setRunStatusText(err.message);
    }
  };

  const resetRunModeToggles = () => {
    setExecutionMode('execute');
    setGoalMode(false);
    setBoostMode(false);
    setTeamworkMode(false);
    setSwarmMode(false);
    setBrowserMode(false);
    setComputerMode(false);
    setActiveLoadedSkills([]);
    setActiveLoadedSkillsBytes(0);
  };

  const handleNewChat = async () => {
    if (!client || newChatInFlightRef.current) return;
    convSelectionSeqRef.current += 1;
    unsubSseRef.current?.();
    unsubSseRef.current = null;
    speakReqIdRef.current += 1;
    stopActiveAudio();
    setSpeakingMessageId(null);
    const prevConvId = activeConvIdRef.current;
    const hadActiveRun = Boolean(activeRunId);
    const hasUnpersistedMessages =
      messages.length > 0 ||
      hadActiveRun ||
      pendingSendConvIdsRef.current.has(prevConvId) ||
      unpersistedConvsRef.current.has(prevConvId);

    resetRunModeToggles();
    setActiveRunId(null);
    setPendingApproval(null);
    setSpeakingError(null);
    setRunEvents([]);
    setLivePlanSteps([]);
    setLiveSubagents([]);
    setChangedFiles({});
    setActiveCodeFile(null);
    setAiHighlightRange(null);
    setRunStatusText('');
    setRunStatusState('idle');
    setView('chat');

    // Avoid duplicating empty "New Chat" entries if current chat or another unarchived chat is already empty
    const currentConv = conversations.find((c) => c.id === prevConvId);
    if (
      !hasUnpersistedMessages &&
      currentConv &&
      !currentConv.archived_at &&
      String(currentConv.title || '').trim().toLowerCase() === 'new chat' &&
      Number(currentConv.message_count ?? 0) === 0
    ) {
      void refreshConversations(client);
      return;
    }

    const existingEmpty = !hasUnpersistedMessages
      ? conversations.find(
          (c) =>
            c.id !== prevConvId &&
            !c.archived_at &&
            !pendingSendConvIdsRef.current.has(c.id) &&
            !unpersistedConvsRef.current.has(c.id) &&
            String(c.title || '').trim().toLowerCase() === 'new chat' &&
            Number(c.message_count ?? 1) === 0,
        )
      : undefined;
    if (existingEmpty) {
      activeConvIdRef.current = existingEmpty.id;
      setActiveConvId(existingEmpty.id);
      setMessages([]);
      void refreshConversations(client);
      return;
    }

    newChatInFlightRef.current = true;
    try {
      const pendingCreate = inFlightCreateRunRef.current[prevConvId];
      if (pendingCreate) {
        await Promise.race([pendingCreate.catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
      }

      const conv = await client.req<{ id: string; reused?: boolean; workspace_root?: string | null }>(
        '/api/conversations',
        {
          method: 'POST',
          body: JSON.stringify({
            title: 'New Chat',
            bot_id: selectedBotId,
            workspace_root: workspaceRoot,
            provider_id: selectedProviderId,
            model_id: selectedModelId,
          }),
        },
      );
      activeConvIdRef.current = conv.id;
      setActiveConvId(conv.id);
      setMessages([]);
      if (!conv.reused) {
        setCurrentAttachments([], conv.id);
        setDraftByConv((prev) => ({ ...prev, [conv.id]: '' }));
      }
      setConversations((prev) => {
        const withoutDup = prev.filter((c) => c.id !== conv.id);
        return [
          {
            id: conv.id,
            title: 'New Chat',
            bot_id: selectedBotId,
            workspace_root: conv.workspace_root ?? workspaceRoot,
            provider_id: selectedProviderId,
            model_id: selectedModelId,
            message_count: 0,
          },
          ...withoutDup,
        ];
      });
      await refreshConversations(client);
    } finally {
      newChatInFlightRef.current = false;
    }
  };

  const handleSelectConversation = async (c: any) => {
    const selectSeq = ++convSelectionSeqRef.current;
    unsubSseRef.current?.();
    unsubSseRef.current = null;
    speakReqIdRef.current += 1;
    stopActiveAudio();
    setSpeakingMessageId(null);
    activeConvIdRef.current = c.id;
    setActiveConvId(c.id);
    setView('chat');
    resetRunModeToggles();
    setActiveRunId(null);
    setPendingApproval(null);
    setSpeakingError(null);
    setRunEvents([]);
    setLivePlanSteps([]);
    setLiveSubagents([]);
    setRunStatusText('');
    setRunStatusState('idle');
    const nextWs = c.workspace_root || workspaceRoot || null;
    setWorkspaceRoot(nextWs);
    setChangedFiles({});
    setActiveCodeFile(null);
    setAiHighlightRange(null);
    if (c.provider_id) setSelectedProviderId(c.provider_id);
    if (c.model_id) setSelectedModelId(c.model_id);
    if (c.bot_id) setSelectedBotId(c.bot_id);
    if (client) {
      const pendingCreate = inFlightCreateRunRef.current[c.id];
      if (pendingCreate) {
        await Promise.race([pendingCreate.catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
        if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;
      }

      const [msgRes, runsRes] = await Promise.all([
        client.req<{ messages: ChatMessage[] }>(`/api/conversations/${c.id}/messages`).catch(() => ({ messages: [] as ChatMessage[] })),
        client.listConversationRuns(c.id).catch(() => ({ runs: [] as any[] })),
      ]);
      if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;

      const loadedMessages = msgRes.messages || [];
      const runningRun = (runsRes.runs || []).find((r: any) =>
        ['running', 'waiting', 'waiting_approval', 'queued', 'retrying'].includes(String(r.status || '').toLowerCase()),
      );
      const lastLoadedMsg = loadedMessages[loadedMessages.length - 1];
      if (runningRun && lastLoadedMsg?.role !== 'assistant') {
        const streamMsgId = `a_stream_${runningRun.id}`;
        const activeBotObj = bots.find((b) => b.id === (runningRun.bot_id || selectedBotId)) || bots[0];
        const hasStreamingAlready = loadedMessages.some((m) => m.id === streamMsgId);
        const withPlaceholder: ChatMessage[] = hasStreamingAlready
          ? loadedMessages
          : [
              ...loadedMessages,
              {
                id: streamMsgId,
                role: 'assistant',
                content: '',
                reasoning_summary: '',
                streaming: true,
                bot_id: activeBotObj?.id || selectedBotId,
                bot_name: activeBotObj?.name || 'Gemini',
                worker_reports: [],
                citations: [],
              },
            ];
        setMessages(withPlaceholder);
        setActiveRunId(runningRun.id);
        const runSt = String(runningRun.status || '').toLowerCase();
        setRunStatusState(runSt === 'waiting' || runSt === 'waiting_approval' ? 'waiting' : 'running');
        setRunStatusText(
          runSt === 'waiting' || runSt === 'waiting_approval'
            ? 'Waiting for approval...'
            : 'Reattached to running task...',
        );
        attachRunStream(client, runningRun.id, c.id, streamMsgId, 0, nextWs);
      } else {
        setMessages(loadedMessages);
      }
      if (nextWs) {
        await refreshWorkspaceTree(client, nextWs);
      }
    }
  };
  selectConversationRef.current = handleSelectConversation;

  const handleArchiveConversation = async (conv: any, archive: boolean) => {
    if (!client) return;
    await client.archiveConversation(conv.id, archive);
    const nextStamp = archive ? new Date().toISOString() : null;
    const updated = conversations.map((c) => (c.id === conv.id ? { ...c, archived_at: nextStamp } : c));
    setConversations(updated);
    if (archive && conv.id === activeConvId) {
      const nextActive = updated.find((c) => !c.archived_at);
      if (nextActive) {
        await handleSelectConversation(nextActive);
      } else {
        await handleNewChat();
      }
    }
  };

  const handleConfirmDeleteConversation = async () => {
    if (!client || !confirmDeleteConv) return;
    const targetId = confirmDeleteConv.id;
    setConfirmDeleteConv(null);
    unpersistedConvsRef.current.delete(targetId);
    pendingSendConvIdsRef.current.delete(targetId);
    setDraftByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
    setAttachmentsByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
    await client.deleteConversation(targetId);
    const remaining = conversations.filter((c) => c.id !== targetId);
    setConversations(remaining);
    if (targetId === activeConvId) {
      const nextConv = remaining.find((c) => !c.archived_at) || remaining[0];
      if (nextConv) {
        await handleSelectConversation(nextConv);
      } else {
        await handleNewChat();
      }
    }
  };

  const handleChangeVoice = (nextModel: string, nextVoice: string) => {
    setVoiceModel(nextModel);
    setVoiceName(nextVoice);
    voiceModelRef.current = nextModel;
    voiceNameRef.current = nextVoice;
    if (client) {
      void client.req('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ scope: 'global', key: 'voice_model', value: nextModel }),
      });
      void client.req('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ scope: 'global', key: 'voice_name', value: nextVoice }),
      });
    }
  };

  const speakAssistantText = async (msgId: string, rawText: string) => {
    if (!client) return;
    setSpeakingError(null);
    const reqId = ++speakReqIdRef.current;
    const targetConvId = activeConvIdRef.current;
    if (speakingMessageId === msgId) {
      stopActiveAudio();
      setSpeakingMessageId(null);
      return;
    }
    const clean = rawText
      .replace(/```[\s\S]*?```/g, ' code snippet omitted ')
      .replace(/[#>*_`]/g, ' ')
      .trim()
      .slice(0, 2200);
    if (!clean) return;
    setSpeakingMessageId(msgId);
    try {
      const res = await client.synthesizeVoice({
        text: clean,
        model: voiceModelRef.current,
        voice: voiceNameRef.current,
      });
      if (speakReqIdRef.current !== reqId || activeConvIdRef.current !== targetConvId) {
        return;
      }
      if (!res?.tts?.data_url) {
        throw new Error('OpenRouter voice synthesis returned no audio.');
      }
      await playVoiceDataUrl(res.tts.data_url, () => {
        setSpeakingMessageId((curr) => (curr === msgId ? null : curr));
      });
    } catch (err: any) {
      if (speakReqIdRef.current !== reqId || activeConvIdRef.current !== targetConvId) {
        return;
      }
      setSpeakingMessageId((curr) => (curr === msgId ? null : curr));
      const errMsg = err?.message || 'OpenRouter TTS failed';
      setSpeakingError({ msgId, error: errMsg });
      setRunStatusState('error');
      setRunStatusText(`Voice error: ${errMsg}`);
    }
  };

  const handleToggleRecordingVoice = async () => {
    if (isRecordingVoice) {
      setIsRecordingVoice(false);
      const capture = activeCaptureRef.current;
      activeCaptureRef.current = null;
      if (!capture) return;
      const targetConvId = activeConvIdRef.current;
      setVoiceBusy(true);
      setRunStatusText('Transcribing voice via OpenRouter...');
      try {
        const clip = await capture.stop();
        if (!client || !clip.wavBase64) {
          throw new Error('No recorded audio available for OpenRouter transcription');
        }
        const res = await client.transcribeVoice({
          audio_base64: clip.wavBase64,
          format: 'wav',
          hint_lang: 'en',
        });
        const transcript = (res.transcript?.text || '').trim();
        if (transcript) {
          setDraftByConv((prev) => ({
            ...prev,
            [targetConvId]: prev[targetConvId]
              ? `${prev[targetConvId].trimEnd()} ${transcript}`
              : transcript,
          }));
        }
        setRunStatusText(transcript ? 'Voice transcribed' : 'No speech detected');
      } catch (err: any) {
        setRunStatusState('error');
        setRunStatusText(`Voice error: ${err?.message || 'Transcription failed'}`);
      } finally {
        setVoiceBusy(false);
      }
      return;
    }

    try {
      const capture = await startVoiceCapture();
      activeCaptureRef.current = capture;
      setIsRecordingVoice(true);
      setRunStatusText('Recording... Click Mic again to transcribe via OpenRouter');
    } catch (err: any) {
      setRunStatusText(`Mic unavailable: ${err?.message || 'Permission denied'}`);
    }
  };

  const handleComputerAction = async (payload: Parameters<RuntimeApiClient['computerAction']>[0]) => {
    if (!client) return;
    setBotDesktopBusy(true);
    try {
      const res = await client.computerAction(payload);
      setBotComputerState(res.state);
    } catch (err: any) {
      setRunStatusText(`Bot Computer note: ${err?.message || 'Action failed'}`);
    } finally {
      setBotDesktopBusy(false);
    }
  };

  const handleToggleBotComputer = async () => {
    if (!client) return;
    setView('chat');
    if (!computerDrawerOpen) {
      setComputerDrawerOpen(true);
      const res = await client.setComputerVisibility(true);
      setBotComputerState(res.state);
      return;
    }
    if (botComputerState && !botComputerState.visible_in_ui) {
      const res = await client.setComputerVisibility(true);
      setBotComputerState(res.state);
      return;
    }
    setComputerDrawerOpen(false);
    const res = await client.setComputerVisibility(false);
    setBotComputerState(res.state);
  };

  const handleCloseBotComputer = async () => {
    if (!client) return;
    setComputerDrawerOpen(false);
    const res = await client.closeComputer();
    setBotComputerState(res.state);
  };

  const handleTogglePet = async () => {
    const next = await setPetWindowVisible(!petVisible);
    setPetVisible(next);
  };

  const handleChangeExecutionMode = (nextMode: ExecutionMode) => {
    setExecutionMode(nextMode);
    if (nextMode === 'plan_only') {
      setGoalMode(false);
    }
    if (client && activeRunId) {
      void client
        .updateRunPolicy(activeRunId, { execution_mode: nextMode })
        .then(() => {
          setRunStatusText(`Live mode updated: ${nextMode === 'plan_only' ? 'Plan Only' : 'Execute'}`);
        })
        .catch(() => {});
    }
  };

  const handleChangePermissionProfile = (nextPerm: PermissionProfile) => {
    setPermissionProfile(nextPerm);
    if (client && activeRunId) {
      if (nextPerm === 'auto_approve' || nextPerm === 'full_access') {
        if (pendingApproval) {
          setPendingApproval(null);
          setRunStatusState('running');
          setRunStatusText('Access upgraded live — resuming agent...');
        }
      }
      void client
        .updateRunPolicy(activeRunId, { permission_profile: nextPerm })
        .then(() => {
          setRunStatusText(
            `Access updated live: ${
              nextPerm === 'full_access'
                ? 'Full Access'
                : nextPerm === 'auto_approve'
                  ? 'Auto Approve'
                  : 'Ask Every Time'
            }`
          );
        })
        .catch(() => {});
    }
  };

  const paletteState = useMemo(() => {
    const slashMatch = currentDraft.match(/(?:^|\s)(\/[a-z]*)$/i);
    if (slashMatch) {
      const q = slashMatch[1].toLowerCase();
      const items = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q)).map((c) => ({
        kind: 'slash' as const,
        key: c.cmd,
        label: c.cmd,
        subtitle: c.desc,
      }));
      return { token: slashMatch[1], items };
    }
    const mentionMatch = currentDraft.match(/(?:^|\s)(@[a-z0-9_-]*)$/i);
    if (mentionMatch) {
      const q = mentionMatch[1].slice(1).toLowerCase();
      const skillItems = installedSkills
        .filter((s) => s.name.toLowerCase().includes(q))
        .map((s) => ({
          kind: 'skill' as const,
          key: `skill:${s.name}`,
          label: `@${s.name}`,
          subtitle: `Installed skill (${s.source_scope}): ${s.description}`,
        }));
      const botItems = bots
        .filter((b) => b.name.toLowerCase().includes(q))
        .map((b) => ({
          kind: 'bot' as const,
          key: `bot:${b.id}`,
          label: `@${b.name}`,
          subtitle: `Bot (${b.role})`,
        }));
      return { token: mentionMatch[1], items: [...botItems, ...skillItems].slice(0, 20) };
    }
    return { token: '', items: [] as { kind: 'slash' | 'skill' | 'bot'; key: string; label: string; subtitle: string }[] };
  }, [currentDraft, installedSkills, bots]);

  const botNamesList = useMemo(() => bots.map((b) => b.name), [bots]);

  useEffect(() => {
    setPaletteIndex(0);
  }, [paletteState.token]);

  const applyPaletteSelection = (item: { kind: 'slash' | 'skill' | 'bot'; key: string; label: string }) => {
    const suffixStrip = (draft: string, token: string) =>
      token ? draft.slice(0, draft.length - token.length) : draft;

    if (item.kind === 'slash') {
      const cleaned = suffixStrip(currentDraft, paletteState.token).trimStart();
      if (item.label === '/plan') {
        handleChangeExecutionMode('plan_only');
        setCurrentDraft(cleaned);
        setRunStatusText('Plan Mode active — describe what to plan');
      } else if (item.label === '/goal') {
        setGoalMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Goal Mode active — autonomous checklist & verification');
      } else if (item.label === '/boost') {
        setBoostMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Boost Mode active — deep reasoning & verification');
      } else if (item.label === '/teamwork') {
        setTeamworkMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Teamwork Mode active — Studio bots collaborate & report');
      } else if (item.label === '/swarm') {
        setSwarmMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Swarm Mode active — parallel worker lanes');
      } else if (item.label === '/browser') {
        setBrowserMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Browser Mode active — describe URL or web automation task');
      } else if (item.label === '/execute') {
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
      } else if (item.label === '/full') {
        handleChangePermissionProfile('full_access');
        setCurrentDraft(cleaned);
      } else if (item.label === '/auto') {
        handleChangePermissionProfile('auto_approve');
        setCurrentDraft(cleaned);
      } else if (item.label === '/ask') {
        handleChangePermissionProfile('ask_every_time');
        setCurrentDraft(cleaned);
      } else if (item.label === '/computer') {
        setComputerMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Computer Use Mode active — enter desktop task (Blue Plan -> Rainbow Execute)');
      }
    } else {
      const base = suffixStrip(currentDraft, paletteState.token);
      setCurrentDraft(`${base}${item.label} `);
    }
    composerInputRef.current?.focus();
  };

  const filteredConversations = useMemo(() => {
    if (chatFilter === 'archived') {
      return conversations.filter((c) => Boolean(c.archived_at));
    }
    return conversations.filter((c) => !c.archived_at);
  }, [conversations, chatFilter]);

  const isHomeEmpty = view === 'chat' && messages.length === 0 && !pendingApproval;
  const changedCount = Object.keys(changedFiles).length;
  const isSignedIn = Boolean(googleAuthStatus?.signed_in);

  return (
    <div className="studio-root">
      <WindowTitleBar
        petVisible={petVisible}
        onTogglePet={() => void handleTogglePet()}
        subtitle={
          view === 'chat'
            ? workspaceRoot
              ? workspaceRoot.split(/[/\\]/).pop()
              : undefined
            : view === 'bots'
              ? 'Bot Studio'
              : view === 'models'
                ? 'Models'
                : view === 'extensions'
                  ? 'Skills, Connectors & Free APIs'
                  : view === 'schedules'
                    ? 'Schedules'
                    : 'Settings'
        }
      />
      <div className="studio-shell">
      <aside className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`} aria-label="Main Navigation">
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
            aria-label="Toggle sidebar"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
        </div>

        <button type="button" className={`nav-btn ${view === 'chat' ? 'active' : ''}`} onClick={handleNewChat}>
          <MessageSquarePlus size={16} />
          {sidebarOpen && <span>New Chat</span>}
        </button>

        {sidebarOpen && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 4 }}>
            <div className="sidebar-section-label">My Bots</div>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 6px', fontSize: 11, border: 'none', background: 'transparent' }}
              title="Open Bot Studio"
              aria-label="Open Bot Studio"
              onClick={() => setView('bots')}
            >
              <Plus size={13} />
            </button>
          </div>
        )}
        <div className="bot-roster">
          {bots.map((b) => {
            const av = avatarMap[b.id] || getDefaultAvatarForBot(b.id, b.role);
            const isSel = b.id === selectedBotId && view === 'chat';
            return (
              <div key={b.id} className="bot-roster-row">
                <button
                  type="button"
                  className={`bot-roster-item ${isSel ? 'active' : ''}`}
                  style={{ flex: 1, minWidth: 0 }}
                  title={`${b.name} (${b.role})`}
                  onClick={() => {
                    setSelectedBotId(b.id);
                    setView('chat');
                  }}
                >
                  <GeminiBot3D
                    shape={av.shape}
                    finish={normalizeBotFinish(av.finish)}
                    mood={b.id === selectedBotId ? activeBotMood : 'idle'}
                    size={26}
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
              </div>
            );
          })}
        </div>

        <button type="button" className={`nav-btn ${view === 'bots' ? 'active' : ''}`} onClick={() => setView('bots')}>
          <SlidersHorizontal size={16} />
          {sidebarOpen && <span>Bot Studio</span>}
        </button>
        <button type="button" className={`nav-btn ${view === 'models' ? 'active' : ''}`} onClick={() => setView('models')}>
          <Cpu size={16} />
          {sidebarOpen && <span>Models</span>}
        </button>
        <button type="button" className={`nav-btn ${view === 'extensions' ? 'active' : ''}`} onClick={() => setView('extensions')}>
          <Puzzle size={16} />
          {sidebarOpen && <span>Skills &amp; MCP</span>}
        </button>
        <button type="button" className={`nav-btn ${view === 'schedules' ? 'active' : ''}`} onClick={() => setView('schedules')}>
          <CalendarClock size={16} />
          {sidebarOpen && <span>Schedules</span>}
        </button>

        {sidebarOpen && conversations.length > 0 && (
          <div style={{ flex: 1, minHeight: 60, overflowY: 'auto', marginTop: 4, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 8px 6px' }}>
              <div style={{ fontSize: 11, color: 'var(--text-subtle)' }}>Chats</div>
              <div className="chat-filter-pills">
                <button
                  type="button"
                  className={`chat-filter-pill ${chatFilter === 'active' ? 'active' : ''}`}
                  data-testid="chats-filter-active"
                  onClick={() => setChatFilter('active')}
                >
                  Active
                </button>
                <button
                  type="button"
                  className={`chat-filter-pill ${chatFilter === 'archived' ? 'active' : ''}`}
                  data-testid="chats-filter-archived"
                  onClick={() => setChatFilter('archived')}
                >
                  Archived
                </button>
              </div>
            </div>
            {filteredConversations.slice(0, 20).map((c) => (
              <div
                key={c.id}
                className={`conv-row-wrap ${c.id === activeConvId ? 'active' : ''}`}
                data-testid={`conv-row-${c.id}`}
              >
                <button
                  type="button"
                  className={`nav-btn ${c.id === activeConvId ? 'active' : ''}`}
                  style={{ flex: 1, minWidth: 0 }}
                  onClick={() => void handleSelectConversation(c)}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</span>
                </button>
                <div className="conv-row-actions">
                  <button
                    type="button"
                    className="conv-action-btn"
                    title={c.archived_at ? 'Unarchive chat' : 'Archive chat'}
                    aria-label={c.archived_at ? 'Unarchive chat' : 'Archive chat'}
                    data-testid={`archive-conv-${c.id}`}
                    onClick={() => void handleArchiveConversation(c, !c.archived_at)}
                  >
                    {c.archived_at ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                  </button>
                  <button
                    type="button"
                    className="conv-action-btn danger"
                    title="Delete chat permanently"
                    aria-label="Delete chat permanently"
                    data-testid={`delete-conv-${c.id}`}
                    onClick={() => setConfirmDeleteConv({ id: c.id, title: c.title || 'Chat' })}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div style={{ marginTop: 'auto', display: 'grid', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
          <button
            type="button"
            className="account-dock"
            data-testid="google-auth-btn"
            onClick={() => setShowGoogleAuthModal(true)}
            title="Sign in with Google"
          >
            {googleAuthStatus?.signed_in && googleAuthStatus.user ? (
              googleAuthStatus.user.picture && !sidebarAvatarFailed ? (
                <img
                  src={googleAuthStatus.user.picture}
                  alt={googleAuthStatus.user.name}
                  referrerPolicy="no-referrer"
                  onError={() => setSidebarAvatarFailed(true)}
                  style={{ width: 26, height: 26, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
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
                    : 'Sign in with Google'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {googleAuthStatus?.signed_in && googleAuthStatus.user
                    ? googleAuthStatus.user.email
                    : 'One-click desktop sign-in'}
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
            {sidebarOpen && <span>Settings</span>}
          </button>
        </div>
      </aside>

      <main className="main-area">
        <header className="global-workspace-bar" data-testid="global-workspace-bar">
          <div className="topbar-group">
            <button type="button" className="pill-btn" data-testid="pick-workspace-btn" onClick={handlePickWorkspace}>
              <FolderOpen size={14} />
              <span>{workspaceRoot ? workspaceRoot.split(/[/\\]/).pop() : 'Select Project'}</span>
            </button>

            <button
              type="button"
              className={`pill-btn ${codePanelOpen ? 'primary' : ''}`}
              data-testid="toggle-code-panel-btn"
              onClick={async () => {
                const next = !codePanelOpen;
                setCodePanelOpen(next);
                if (next && client && workspaceRoot) {
                  await refreshWorkspaceTree(client, workspaceRoot);
                }
              }}
            >
              <Code2 size={14} />
              <span>Code / Files</span>
              {changedCount > 0 && (
                <span className="badge ok" style={{ marginLeft: 2 }}>
                  {changedCount}
                </span>
              )}
            </button>
          </div>

          <div className="topbar-group">
            <button
              type="button"
              className={`pill-btn ${computerDrawerOpen ? 'primary' : ''}`}
              data-testid="topbar-computer-btn"
              onClick={() => void handleToggleBotComputer()}
              title="Show / hide Hybrid Bot Computer (Blue plan -> Rainbow execute)"
            >
              <Monitor size={14} />
              <span>Bot Computer</span>
              {botComputerState?.active && <span className="bot-dot" />}
            </button>

            <button
              type="button"
              className={`pill-btn ${petVisible ? 'primary' : ''}`}
              data-testid="topbar-pet-btn"
              onClick={() => void handleTogglePet()}
              title="Pop out / hide animated Desktop Pet"
            >
              <Bot size={14} />
              <span>Pet</span>
            </button>

            <button
              type="button"
              className="pill-btn num-tabular"
              data-testid="context-meter-btn"
              onClick={() => setShowContextModal(true)}
            >
              <Gauge size={14} />
              <span>
                {contextBreakdown?.context_limit
                  ? `${contextBreakdown.usage_percent}% context`
                  : `${contextBreakdown?.next_request_total || 0} tok (Est.)`}
              </span>
            </button>
          </div>
        </header>

        <div className="workspace-split">
          <div className="chat-column">
            {view === 'chat' && (
              <>
                {botComputerState && (botComputerState.active || computerDrawerOpen) && (
                  <BotDesktopPanel
                    state={botComputerState}
                    busy={botDesktopBusy}
                    onAction={handleComputerAction}
                    onToggleVisibility={async (vis) => {
                      if (!client) return;
                      const res = await client.setComputerVisibility(vis);
                      setBotComputerState(res.state);
                    }}
                    onClose={handleCloseBotComputer}
                  />
                )}
                <div className={`chat-stage ${isHomeEmpty ? 'empty-stage' : ''}`}>
                  <div className="reading-column">
                    {isHomeEmpty ? (
                      <div className="hero-bot-stage">
                        <div className="hero-bot-backdrop">
                          <GeminiBot3D
                            shape={activeBotAvatar.shape}
                            finish={normalizeBotFinish(activeBotAvatar.finish)}
                            mood={activeBotMood}
                            size={128}
                            interactive
                            label={`${activeBot?.name || 'Gemini'}`}
                          />
                        </div>
                        <span className="badge" data-testid="hero-bot-name" style={{ marginTop: 6 }}>
                          {activeBot?.name || 'Gemini'}
                        </span>
                        <h1>What are we building?</h1>
                        <p>Ask anything or open a project folder to run an autonomous coding agent.</p>
                      </div>
                    ) : (
                      <div className="messages-viewport-wrap">
                        <div className="messages-scroll" ref={messagesScrollRef}>
                          {messages.map((m) =>
                            m.role === 'user' ? (
                              <div key={m.id} className="msg-user" data-msg-id={m.id}>
                                <div className="msg-user-text">
                                  {splitBotMentions(m.content, botNamesList).map((part, pIdx) =>
                                    part.isMention ? (
                                      <span key={pIdx} className="mention-bot-blue">
                                        {part.text}
                                      </span>
                                    ) : (
                                      <React.Fragment key={pIdx}>{part.text}</React.Fragment>
                                    ),
                                  )}
                                </div>
                                {m.attachments && m.attachments.length > 0 && (
                                  <>
                                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
                                      Attached: {m.attachments.map((a) => `${a.name} (${Math.max(1, Math.ceil(a.size / 1024))} KB)`).join(', ')}
                                    </div>
                                    {m.attachments.some((a) => a.preview_url) && (
                                      <div className="msg-image-grid">
                                        {m.attachments.map(
                                          (a, idx) =>
                                            a.preview_url && (
                                              <img
                                                key={idx}
                                                src={a.preview_url}
                                                alt={a.name}
                                                className="msg-image-preview"
                                              />
                                            ),
                                        )}
                                      </div>
                                    )}
                                  </>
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
                                    dangerouslySetInnerHTML={{
                                      __html: renderSafeMarkdown(m.content, Boolean(m.streaming), botNamesList),
                                    }}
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
                                {!m.streaming && m.worker_reports && m.worker_reports.length > 0 && (
                                  <details className="worker-reports-panel" data-testid="worker-reports-panel" open>
                                    <summary className="panel-details-summary">
                                      <Users size={13} />
                                      <span>Team Bot Reports ({m.worker_reports.length})</span>
                                    </summary>
                                    <div className="worker-reports-list">
                                      {m.worker_reports.map((rep, rIdx) => {
                                        const targetName = rep.bot_name || rep.bot_slug || 'Worker';
                                        const callerName = rep.caller_bot_name || m.bot_name || activeBot?.name || 'Gemini';
                                        const askedGoal = rep.delegated_goal || rep.goal || '';
                                        const joinText = rep.joined_notice || `${targetName} joined the conversation`;
                                        const matchedBot = bots.find(
                                          (b) =>
                                            (rep.bot_id && b.id === rep.bot_id) ||
                                            b.slug.toLowerCase() === rep.bot_slug.toLowerCase() ||
                                            b.name.toLowerCase() === targetName.toLowerCase(),
                                        );
                                        const repAvatar = matchedBot
                                          ? avatarMap[matchedBot.id] || getDefaultAvatarForBot(matchedBot.id, matchedBot.role)
                                          : getDefaultAvatarForBot(rep.bot_id || rep.bot_slug || targetName);

                                        return (
                                          <div key={rep.task_id || rIdx} className="worker-report-card">
                                            <div className="bot-ping-header" data-testid="bot-ping-header">
                                              <strong>{callerName}</strong>{' '}
                                              <span className="bot-ping-arrow">&rarr;</span>{' '}
                                              <span className="mention-bot-blue">@{targetName}</span>
                                              {askedGoal && <span className="bot-ping-goal">: {askedGoal}</span>}
                                            </div>
                                            <div className="bot-join-banner" data-testid="bot-join-banner">
                                              <Bot size={13} />
                                              <span>{joinText}</span>
                                            </div>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap', minWidth: 0 }}>
                                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                                                <GeminiBot3D
                                                  shape={repAvatar.shape}
                                                  finish={normalizeBotFinish(repAvatar.finish)}
                                                  mood="happy"
                                                  size={26}
                                                />
                                                <span className="badge">{targetName}</span>
                                              </div>
                                              <span className="badge ok" style={{ flexShrink: 0 }}>Reported</span>
                                            </div>
                                            {rep.report && (
                                              <div
                                                className="reading-prose worker-report-markdown"
                                                data-testid="worker-report-markdown"
                                                dangerouslySetInnerHTML={{
                                                  __html: renderSafeMarkdown(rep.report, false, botNamesList),
                                                }}
                                              />
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </details>
                                )}
                                {m.citations && m.citations.length > 0 && (
                                  <details className="citations-panel" data-testid="citations-panel" open>
                                    <summary className="panel-details-summary">
                                      <Globe size={13} />
                                      <span>Searched Sites &amp; Results ({m.citations.length})</span>
                                    </summary>
                                    <div className="citations-list">
                                      {m.citations.map((cit, cIdx) => {
                                        let fallbackDomain = 'web';
                                        try {
                                          fallbackDomain = new URL(cit.canonical_url).hostname.replace(/^www\./, '') || 'web';
                                        } catch {
                                          fallbackDomain = 'web';
                                        }
                                        const citDomain = cit.domain || fallbackDomain;
                                        const citExcerpt = cit.excerpt || cit.verified_excerpt || cit.snippet;
                                        return (
                                          <div key={`${cit.canonical_url}:${cIdx}`} className="citation-card">
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                                              <span className="badge">{citDomain}</span>
                                              {cit.provider && <span className="badge">{cit.provider}</span>}
                                              <a
                                                href={cit.canonical_url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="citation-title-link"
                                              >
                                                <span>{cit.title || cit.canonical_url}</span>
                                                <ExternalLink size={11} />
                                              </a>
                                            </div>
                                            {citExcerpt && (
                                              <div className="citation-excerpt">
                                                {citExcerpt}
                                              </div>
                                            )}
                                            {cit.access_note && (
                                              <div className="citation-url" style={{ opacity: 0.78 }}>
                                                {cit.access_note}
                                              </div>
                                            )}
                                            <div className="citation-url">{cit.canonical_url}</div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </details>
                                )}
                                {m.content && !m.streaming && (
                                  <div className="msg-assistant-tools">
                                    {speakingError?.msgId === m.id && (
                                      <span
                                        className="voice-error-text"
                                        data-testid={`voice-error-${m.id}`}
                                        style={{ fontSize: 11.5, color: 'var(--danger)', marginRight: 'auto' }}
                                      >
                                        {speakingError.error}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      className={`msg-speak-btn ${speakingMessageId === m.id ? 'speaking' : ''}`}
                                      data-testid={`speak-msg-${m.id}`}
                                      onClick={() => void speakAssistantText(m.id, m.content)}
                                    >
                                      {speakingMessageId === m.id ? (
                                        <>
                                          <VolumeX size={12} /> Stop Voice
                                        </>
                                      ) : (
                                        <>
                                          <Volume2 size={12} /> Listen
                                        </>
                                      )}
                                    </button>
                                  </div>
                                )}
                              </div>
                            ),
                          )}

                          <LivePlanAndSubagents
                            planSteps={livePlanSteps}
                            subagents={liveSubagents}
                            bots={bots}
                            avatarMap={avatarMap}
                            defaultCallerName={activeBot?.name || 'Gemini'}
                          />

                          {pendingApproval && (
                            <ApprovalCard approval={pendingApproval} onDecide={handleApprovalDecision} />
                          )}

                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, maxWidth: '100%' }}>
                            {(runStatusState !== 'idle' || runStatusText) && (
                              <GeminiBot3D
                                shape={activeBotAvatar.shape}
                                finish={normalizeBotFinish(activeBotAvatar.finish)}
                                mood={activeBotMood}
                                size={36}
                              />
                            )}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <ActivityVisualizer state={runStatusState} statusText={runStatusText} recentEvents={runEvents} />
                            </div>
                          </div>
                          <div ref={messagesEndRef} />
                        </div>
                      </div>
                    )}

                    <div
                      className={`composer-shell ${dragOverComposer ? 'drag-active' : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOverComposer(true);
                      }}
                      onDragLeave={() => setDragOverComposer(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOverComposer(false);
                        if (e.dataTransfer?.files?.length) {
                          processAttachedFiles(e.dataTransfer.files);
                        }
                      }}
                    >
                      {!isSignedIn && selectedProviderId === 'gemini_studio' && (
                        <div className="auth-gate-bar" data-testid="auth-required-banner">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                            <Lock size={13} />
                            <span>Sign in with Google to run Gemini 4 AI models.</span>
                          </span>
                          <button
                            type="button"
                            className="pill-btn primary"
                            style={{ minHeight: 26, fontSize: 11.5, padding: '0 10px' }}
                            onClick={() => setShowGoogleAuthModal(true)}
                          >
                            Sign in
                          </button>
                        </div>
                      )}

                      {attachments.length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                          {attachments.map((a, idx) => (
                            <span key={idx} className="attachment-pill">
                              {a.kind === 'image' ? (
                                <img src={a.content} alt={a.name} className="attachment-thumb" />
                              ) : (
                                <ImageIcon size={12} style={{ color: 'var(--text-muted)', display: 'none' }} />
                              )}
                              <span>
                                {a.name} ({Math.max(1, Math.ceil(a.size / 1024))} KB)
                              </span>
                              <button
                                type="button"
                                className="attachment-remove-btn"
                                aria-label={`Remove ${a.name}`}
                                onClick={() => setCurrentAttachments((prev) => prev.filter((_, i) => i !== idx))}
                              >
                                <X size={12} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}

                      {(goalMode || boostMode || teamworkMode || swarmMode || browserMode || computerMode) && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                          {goalMode && (
                            <span className="composer-mode-chip" data-testid="goal-mode-active-chip">
                              Goal Mode Active
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Goal Mode" onClick={() => setGoalMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {boostMode && (
                            <span className="composer-mode-chip" data-testid="boost-mode-active-chip">
                              <Sparkles size={11} /> Boost Active
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Boost Mode" onClick={() => setBoostMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {teamworkMode && (
                            <span className="composer-mode-chip" data-testid="teamwork-mode-active-chip">
                              <Users size={11} /> Teamwork
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Teamwork" onClick={() => setTeamworkMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {swarmMode && (
                            <span className="composer-mode-chip" data-testid="swarm-mode-active-chip">
                              Swarm Parallel
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Swarm" onClick={() => setSwarmMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {browserMode && (
                            <span className="composer-mode-chip" data-testid="browser-mode-active-chip">
                              Browser Mode
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Browser" onClick={() => setBrowserMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {computerMode && (
                            <span className="composer-mode-chip" data-testid="computer-mode-active-chip">
                              Computer Use (Blue Plan -&gt; Rainbow)
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Computer Use" onClick={() => setComputerMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                        </div>
                      )}

                      {paletteState.items.length > 0 && (
                        <div className="slash-menu" role="listbox" data-testid="slash-command-menu">
                          {paletteState.items.map((item, idx) => (
                            <button
                              key={item.key}
                              type="button"
                              role="option"
                              aria-selected={idx === paletteIndex}
                              className={`slash-menu-item ${idx === paletteIndex ? 'active' : ''}`}
                              onClick={() => applyPaletteSelection(item)}
                            >
                              <strong>{item.label}</strong>
                              <span className="slash-menu-desc">{item.subtitle}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      <textarea
                        ref={composerInputRef}
                        data-testid="composer-input"
                        className="composer-textarea"
                        placeholder="Ask anything, type /plan /goal /boost /swarm /computer, @bot or @skill, paste/drop an image... (Enter to send)"
                        value={currentDraft}
                        onChange={(e) => setCurrentDraft(e.target.value)}
                        onPaste={handleComposerPaste}
                        onCompositionStart={() => setIsComposingIme(true)}
                        onCompositionEnd={() => setIsComposingIme(false)}
                        onKeyDown={(e) => {
                          if (paletteState.items.length > 0) {
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              setPaletteIndex((prev) => (prev + 1) % paletteState.items.length);
                              return;
                            }
                            if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              setPaletteIndex((prev) => (prev - 1 + paletteState.items.length) % paletteState.items.length);
                              return;
                            }
                            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !isComposingIme)) {
                              e.preventDefault();
                              applyPaletteSelection(paletteState.items[paletteIndex] || paletteState.items[0]);
                              return;
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              setCurrentDraft(currentDraft.slice(0, currentDraft.length - paletteState.token.length));
                              return;
                            }
                          }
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
                            accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.jsx,.py,.rs,.html,.css,.scss,.yml,.yaml,.toml,.xml,.csv,.sql,.sh,.ps1,.log,.env,.c,.cpp,.h,.go,.java"
                            style={{ display: 'none' }}
                            onChange={handleAttachFile}
                          />
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ minHeight: 29, fontSize: 12 }}
                            aria-label="Attach files or images"
                            data-testid="attach-file-btn"
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <Paperclip size={13} /> Attach
                          </button>

                          <StudioSelect
                            compact
                            placement="up"
                            ariaLabel="Execution Mode"
                            testId="execution-mode-select"
                            value={executionMode}
                            onChange={(val) => handleChangeExecutionMode(val as ExecutionMode)}
                            options={[
                              { value: 'execute', label: 'Execute' },
                              { value: 'plan_only', label: 'Plan Only' },
                            ]}
                          />

                          <StudioSelect
                            compact
                            placement="up"
                            ariaLabel="Permission Profile"
                            testId="permission-profile-select"
                            value={permissionProfile}
                            onChange={(val) => handleChangePermissionProfile(val as PermissionProfile)}
                            options={[
                              { value: 'ask_every_time', label: 'Ask Every Time' },
                              { value: 'auto_approve', label: 'Auto Approve' },
                              { value: 'full_access', label: 'Full Access' },
                            ]}
                          />

                          <div ref={modelPopoverRef} style={{ position: 'relative' }}>
                            <button
                              type="button"
                              className="pill-btn"
                              style={{ minHeight: 29, fontSize: 12 }}
                              data-testid="composer-model-btn"
                              onClick={() => setShowModelPopover(!showModelPopover)}
                              title="Switch Gemini 4 model"
                            >
                              <Cpu size={13} />
                              <span>{formatModelDisplayName(selectedModelId, activeModelMeta)}</span>
                              <ChevronDown size={11} />
                            </button>

                            {showModelPopover && (
                              <div className="model-popover model-popover-up" data-testid="model-quick-popover">
                                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '2px 6px' }}>
                                  Gemini 4 Models
                                </div>
                                {activeModelMeta &&
                                  !gemini4Models.some(
                                    (gm) =>
                                      gm.id === activeModelMeta.id &&
                                      gm.provider_id === activeModelMeta.provider_id,
                                  ) && (
                                    <button
                                      type="button"
                                      className="nav-btn active"
                                      style={{ minHeight: 32, padding: '5px 8px', fontSize: 12.5 }}
                                      onClick={() => setShowModelPopover(false)}
                                    >
                                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {formatModelDisplayName(activeModelMeta.id, activeModelMeta)}
                                      </span>
                                      <span className="badge">Active</span>
                                    </button>
                                  )}
                                {gemini4Models.map((m) => {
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
                                        if (client) {
                                          syncConvMeta(client, activeConvId, {
                                            provider_id: m.provider_id,
                                            model_id: m.id,
                                          });
                                        }
                                      }}
                                    >
                                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {formatModelDisplayName(m.id, m)}
                                      </span>
                                      <span className="badge">Gemini 4</span>
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ justifyContent: 'center', marginTop: 4 }}
                                  onClick={() => {
                                    setShowModelPopover(false);
                                    setView('models');
                                  }}
                                >
                                  Configure models...
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button
                            type="button"
                            className={`mic-btn ${isRecordingVoice ? 'recording' : ''}`}
                            data-testid="voice-mic-btn"
                            disabled={voiceBusy || Boolean(activeRunId) || sendingConvIdState === activeConvId}
                            title={isRecordingVoice ? 'Click to stop & transcribe voice' : 'Speak prompt (Voice STT)'}
                            onClick={() => void handleToggleRecordingVoice()}
                          >
                            {isRecordingVoice ? <MicOff size={14} /> : <Mic size={14} />}
                            {isRecordingVoice && <span>Stop</span>}
                          </button>

                          {activeRunId ? (
                            <button type="button" className="pill-btn" data-testid="stop-run-btn" onClick={handleStop}>
                              <Square size={12} /> Stop
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="send-circle-btn"
                              data-testid="send-prompt-btn"
                              aria-label="Send"
                              title="Send"
                              disabled={(!currentDraft.trim() && attachments.length === 0) || sendingConvIdState === activeConvId}
                              onClick={handleSend}
                            >
                              <ArrowUp size={16} strokeWidth={2.2} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                  {!isHomeEmpty && (
                    <ChatMinimapRail
                      messages={messages}
                      scrollContainerRef={messagesScrollRef}
                      reducedMotion={reducedMotion}
                    />
                  )}
                </div>
              </>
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
              syncConvMeta(client, activeConvId, { provider_id: pid, model_id: mid });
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
            cloudAccount={cloudAccount}
            voiceModel={voiceModel}
            voiceName={voiceName}
            petVisible={petVisible}
            onTogglePet={() => void handleTogglePet()}
            onChangeVoice={handleChangeVoice}
            onOpenGoogleAuth={() => setShowGoogleAuthModal(true)}
            onRefreshCloudAccount={() => refreshCloudAccount(client)}
            onCloudAccountUpdated={(next) => setCloudAccount(next)}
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
                setView('chat');
              }}
              onPickWorkspace={handlePickWorkspace}
              onClose={() => setCodePanelOpen(false)}
            />
          )}
        </div>
      </main>

      {showProjectModal && client && (
        <ProjectFolderModal
          currentRoot={workspaceRoot}
          recentWorkspaces={recentWorkspaces}
          onSelectPath={applyWorkspacePath}
          onClose={() => setShowProjectModal(false)}
        />
      )}

      {showGoogleAuthModal && client && (
        <GoogleAuthModal
          client={client}
          status={googleAuthStatus}
          onStatusChange={(next) => {
            setGoogleAuthStatus(next);
            void refreshCloudAccount(client);
          }}
          onClose={() => setShowGoogleAuthModal(false)}
        />
      )}

      {showOnboarding && (
        <div className="modal-backdrop" role="dialog" aria-label="Welcome">
          <div className="modal-dialog" style={{ maxWidth: 460 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <img src="/brand/gemini-bots-logo.png" alt="Gemini Bots" className="brand-logo" />
              <h2 style={{ margin: 0 }}>Welcome to Gemini Bots</h2>
            </div>
            <p style={{ color: 'var(--text-muted)' }}>
              Sign in with Google to unlock Gemini 4 coding and vision models in your desktop workspace.
            </p>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 18, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="pill-btn primary"
                onClick={() => {
                  localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                  setShowOnboarding(false);
                  setShowGoogleAuthModal(true);
                }}
              >
                Sign in with Google
              </button>
              <button
                type="button"
                className="pill-btn"
                onClick={() => {
                  localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                  setShowOnboarding(false);
                }}
              >
                Skip for offline view
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDeleteConv && (
        <div className="modal-backdrop" role="dialog" aria-label="Delete Chat">
          <div className="modal-dialog" style={{ maxWidth: 420 }}>
            <h3 style={{ marginTop: 0 }}>Delete Chat</h3>
            <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Permanently delete <strong>{confirmDeleteConv.title}</strong> and its message history? This cannot be undone.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" className="pill-btn" onClick={() => setConfirmDeleteConv(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="pill-btn primary"
                style={{ background: '#dc2626', borderColor: '#dc2626' }}
                data-testid="confirm-delete-conv-btn"
                onClick={() => void handleConfirmDeleteConversation()}
              >
                Delete Permanently
              </button>
            </div>
          </div>
        </div>
      )}

      {showContextModal && contextBreakdown && (
        <div className="modal-backdrop" role="dialog" aria-label="Context Window Breakdown">
          <div className="modal-dialog">
            <h3 style={{ marginTop: 0 }}>Context Window Breakdown</h3>
            <p style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{contextBreakdown.note}</p>
            <div className="num-tabular" style={{ display: 'grid', gap: 6, fontSize: 13 }}>
              <div>System prompt: <strong>{contextBreakdown.system_prompt_tokens}</strong></div>
              <div>Conversation: <strong>{contextBreakdown.conversation_tokens}</strong></div>
              <div>Skill metadata: <strong>{contextBreakdown.skill_metadata_tokens}</strong></div>
              <div>Tool schemas: <strong>{contextBreakdown.tool_schema_tokens}</strong></div>
              <div>Attachments: <strong>{contextBreakdown.attachment_tokens}</strong></div>
              <div>Next request total: <strong>{contextBreakdown.next_request_total}</strong></div>
              {contextBreakdown.remaining_tokens !== null && (
                <div>Remaining budget: <strong>{contextBreakdown.remaining_tokens.toLocaleString()}</strong></div>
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
                Compact Context
              </button>
              <button type="button" className="pill-btn primary" onClick={() => setShowContextModal(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}

import { CharacterStudio } from './CharacterStudio';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Crown,
  Download,
  Globe,
  KeyRound,
  Lock,
  MessageSquare,
  Monitor,
  Moon,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Server,
  ShieldCheck,
  Sun,
  Terminal,
  Trash2,
  UserCheck,
  Users,
  Volume2,
} from 'lucide-react';
import {
  APP_VERSION,
  RuntimeApiClient,
  VoiceModelOption,
  formatUpdateNotesSummary,
  mergeBrowserProfilesById,
  restartDesktopApp,
  type BotBrowserPermissionRecord,
  type BotBrowserPermissionValue,
  type BotProfile,
  type BrowserProfileRecord,
  type CloudAccountInfo,
  type CloudAdminChatItem,
  type CloudAdminCodeItem,
  type CloudAdminUserChatsResponse,
  type CloudAdminUserItem,
  type CloudPlanTier,
  type MemoryEntry,
  type UpdateCheckInfo,
} from '../lib/runtime';
import { AdminLiveRoutingPanel } from './AdminLiveRoutingPanel';
import { formatStudioRouteLabel } from './ThinkingDrawer';
import { scanContentForRisks, type SafetyRiskItem } from '../lib/safetyGuard';
import type { GoogleAuthStatus } from './GoogleAuthModal';
import { StudioSelect } from './StudioSelect';
import { SUPPORTED_LOCALES, useI18n, type StudioLocale } from '../lib/i18n';
import { persistTheme, readStoredTheme, type StudioThemePref } from '../lib/theme';

type SettingsCategoryId =
  | 'all'
  | 'account'
  | 'security'
  | 'providers'
  | 'browser'
  | 'memory'
  | 'appearance'
  | 'voice'
  | 'pet'
  | 'updates';

const FALLBACK_PLANS: CloudPlanTier[] = [
  {
    code: 'basic',
    name: 'Basic',
    price_label: 'Free',
    price_uzs: 0,
    daily_token_limit: 5_000_000,
    daily_image_limit: 3,
    daily_deepdive_minutes_limit: 10,
    multiplier_label: '',
  },
  {
    code: 'pro',
    name: 'Pro',
    price_label: '20k UZS / mo',
    price_uzs: 20_000,
    daily_token_limit: 25_000_000,
    daily_image_limit: 20,
    daily_deepdive_minutes_limit: 60,
    multiplier_label: '',
  },
  {
    code: 'max',
    name: 'Max',
    price_label: '100k UZS / mo',
    price_uzs: 100_000,
    daily_token_limit: 125_000_000,
    daily_image_limit: 60,
    daily_deepdive_minutes_limit: 240,
    multiplier_label: '5x Pro',
  },
  {
    code: 'ultra',
    name: 'Ultra',
    price_label: '200k UZS / mo',
    price_uzs: 200_000,
    daily_token_limit: 500_000_000,
    daily_image_limit: 200,
    daily_deepdive_minutes_limit: 600,
    multiplier_label: '20x Pro',
  },
];

function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return Number.isInteger(k) ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(n);
}

function formatTierMultiplier(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  const parenMatch = /\(([^)]+)\)/.exec(trimmed);
  const candidate = (parenMatch ? parenMatch[1] : trimmed).trim();
  const lower = candidate.toLowerCase();
  if (
    lower === '1x' ||
    lower === 'base' ||
    lower.includes('tokens/day') ||
    lower.includes('tokens/kun')
  ) {
    return '';
  }
  return candidate;
}

interface Props {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  globalSystemPrompt: string;
  workspaceSystemPrompt: string;
  fontMode: 'sans' | 'serif' | 'mono';
  fontSize: string;
  reducedMotion: boolean;
  themePref?: StudioThemePref;
  onChangeTheme?: (pref: StudioThemePref) => void;
  winter?: boolean;
  onWinter?: (enabled: boolean) => void;
  googleAuthStatus: GoogleAuthStatus | null;
  cloudAccount: CloudAccountInfo | null;
  initialAdminTab?: 'plan' | 'users' | 'providers';
  adminFocusNonce?: number;
  voiceModel?: string;
  voiceName?: string;
  petVisible?: boolean;
  updateInfo?: UpdateCheckInfo | null;
  checkingUpdates?: boolean;
  installingUpdate?: boolean;
  onCheckUpdates?: () => Promise<void>;
  onInstallUpdate?: () => Promise<void>;
  onTogglePet?: () => void;
  onChangeVoice?: (model: string, voice: string) => void;
  onOpenGoogleAuth: () => void;
  onRefreshCloudAccount: () => Promise<void>;
  onCloudAccountUpdated: (next: CloudAccountInfo) => void;
  onSavePrompt: (scope: string, text: string) => Promise<void>;
  onChangeAppearance: (key: string, val: string) => Promise<void>;
}

export const SettingsView: React.FC<Props> = ({
  client,
  workspaceRoot,
  globalSystemPrompt,
  workspaceSystemPrompt,
  fontMode,
  fontSize,
  reducedMotion,
  themePref: controlledThemePref,
  onChangeTheme,
  winter,
  onWinter,
  googleAuthStatus,
  cloudAccount,
  initialAdminTab,
  adminFocusNonce = 0,
  voiceModel = 'heygen/heygen-voice-1-turbo',
  voiceName = 'noelle',
  petVisible = false,
  updateInfo = null,
  checkingUpdates = false,
  installingUpdate = false,
  onCheckUpdates,
  onInstallUpdate,
  onTogglePet,
  onChangeVoice,
  onOpenGoogleAuth,
  onRefreshCloudAccount,
  onCloudAccountUpdated,
  onSavePrompt,
  onChangeAppearance,
}) => {
  const { locale, setLocale, t } = useI18n();
  const [restartPromptLocale, setRestartPromptLocale] = useState<StudioLocale | null>(null);
  const [restartingApp, setRestartingApp] = useState(false);
  const [settingsSearch, setSettingsSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>('all');
  const [localThemePref, setLocalThemePref] = useState<StudioThemePref>(() => readStoredTheme());
  const effectiveThemePref = controlledThemePref ?? localThemePref;
  const handleSelectTheme = (next: StudioThemePref) => {
    setLocalThemePref(next);
    persistTheme(next);
    onChangeTheme?.(next);
  };
  const [scopeTab, setScopeTab] = useState<'global' | 'workspace'>('global');
  const [globalText, setGlobalText] = useState(globalSystemPrompt);
  const [wsText, setWsText] = useState(workspaceSystemPrompt);
  const [savedNotice, setSavedNotice] = useState('');
  const [diagExport, setDiagExport] = useState('');
  const [voiceModels, setVoiceModels] = useState<VoiceModelOption[]>([]);

  const [refreshingAccount, setRefreshingAccount] = useState(false);
  const [redeemCodeInput, setRedeemCodeInput] = useState('');
  const [redeemBusy, setRedeemBusy] = useState(false);
  const [redeemMessage, setRedeemMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const [grantEmail, setGrantEmail] = useState('');
  const [grantPlan, setGrantPlan] = useState('pro');
  const [grantDays, setGrantDays] = useState('30');
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantStatus, setGrantStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const [codePlan, setCodePlan] = useState('pro');
  const [codeTargetEmail, setCodeTargetEmail] = useState('');
  const [codeDays, setCodeDays] = useState('30');
  const [codeBusy, setCodeBusy] = useState(false);
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [codeError, setCodeError] = useState('');
  const [adminCodes, setAdminCodes] = useState<CloudAdminCodeItem[]>([]);

  // Admin 3-tab Console state (Users & Chats + Providers & Security)
  const adminCardRef = useRef<HTMLDivElement | null>(null);
  const [adminTab, setAdminTab] = useState<'plan' | 'users' | 'providers'>(initialAdminTab || 'plan');
  const [adminUsersSearch, setAdminUsersSearch] = useState('');
  const [adminUsersSort, setAdminUsersSort] = useState('last_active');
  const [adminUsers, setAdminUsers] = useState<CloudAdminUserItem[]>([]);
  const [adminUsersLoading, setAdminUsersLoading] = useState(false);
  const [adminUsersError, setAdminUsersError] = useState('');
  const [adminChatsMode, setAdminChatsMode] = useState<'user' | 'others' | 'all'>('user');
  const [selectedAdminUserId, setSelectedAdminUserId] = useState<string | null>(null);
  const [selectedUserDetail, setSelectedUserDetail] = useState<CloudAdminUserChatsResponse | null>(null);
  const [allAuditChats, setAllAuditChats] = useState<CloudAdminChatItem[]>([]);
  const [adminChatsLoading, setAdminChatsLoading] = useState(false);
  const [adminDeviceNotice, setAdminDeviceNotice] = useState('');

  // Memory Brain state
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [memoryFilter, setMemoryFilter] = useState<'all' | 'global' | 'workspace'>('all');
  const [memoryScope, setMemoryScope] = useState<'global' | 'workspace'>('global');
  const [memoryTitle, setMemoryTitle] = useState('');
  const [memoryContent, setMemoryContent] = useState('');
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryNotice, setMemoryNotice] = useState('');
  const [memoryRiskWarning, setMemoryRiskWarning] = useState<SafetyRiskItem[] | null>(null);
  const [updateCheckDone, setUpdateCheckDone] = useState(false);

  // R4 Chrome & Browser Profile Permissions audit matrix state
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfileRecord[]>([]);
  const [botsList, setBotsList] = useState<BotProfile[]>([]);
  const [allPerms, setAllPerms] = useState<BotBrowserPermissionRecord[]>([]);
  const [chromePermBusy, setChromePermBusy] = useState(false);
  const [chromePermNotice, setChromePermNotice] = useState('');
  const [browserSearchQuery, setBrowserSearchQuery] = useState('');
  const deferredBrowserSearch = React.useDeferredValue(browserSearchQuery);
  const [showDetectedProfiles, setShowDetectedProfiles] = useState(false);
  const [adminPageLimit, setAdminPageLimit] = useState(40);
  const permsLookupMap = useMemo(() => {
    const map = new Map<string, BotBrowserPermissionValue>();
    for (const p of allPerms) {
      map.set(`${p.bot_id}\0${p.profile_id}`, p.permission as BotBrowserPermissionValue);
    }
    return map;
  }, [allPerms]);
  const filteredBrowserProfiles = useMemo(() => {
    const q = deferredBrowserSearch.trim().toLowerCase();
    if (!q) return browserProfiles;
    return browserProfiles.filter((prof) =>
      `${prof.name} ${prof.account_email || ''} ${prof.browser_family || ''}`
        .toLowerCase()
        .includes(q),
    );
  }, [browserProfiles, deferredBrowserSearch]);

  useEffect(() => {
    if (!restartPromptLocale) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !restartingApp) {
        setRestartPromptLocale(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [restartPromptLocale, restartingApp]);

  // Chrome Inspector Extension + Remote Debugging state
  const [chromeExtStatus, setChromeExtStatus] = useState<{
    installed: boolean;
    effective_connected?: boolean;
    extension_dir: string;
    runtime_port: number;
    bridge: {
      connected: boolean;
      last_seen_at?: string | null;
      active_url?: string | null;
      active_title?: string | null;
    };
    remote_debugging?: {
      connected: boolean;
      available?: boolean;
      requires_connect?: boolean;
      browser_family?: string | null;
      port?: number | null;
      active_url?: string | null;
      active_title?: string | null;
    };
  } | null>(null);
  const [chromeExtProfileId, setChromeExtProfileId] = useState<string>('');
  const [chromeExtBusy, setChromeExtBusy] = useState(false);
  const [chromeExtNotice, setChromeExtNotice] = useState('');
  const [chromeExtCopied, setChromeExtCopied] = useState(false);

  const loadChromeExtStatus = async () => {
    try {
      const res = await client.getChromeExtensionStatus();
      setChromeExtStatus(res);
    } catch {}
  };

  const loadMemories = async () => {
    try {
      const res = await client.listMemories(workspaceRoot);
      setMemories(res.memories || []);
    } catch {}
  };

  const loadChromePermissions = async () => {
    try {
      const [profRes, botsRes, permsRes] = await Promise.all([
        client.listBrowserProfiles(),
        client.req<{ bots: BotProfile[] }>('/api/bots'),
        client.listAllBrowserPermissions(),
      ]);
      setBrowserProfiles(profRes.profiles || []);
      setBotsList(botsRes.bots || []);
      setAllPerms(permsRes.permissions || []);
    } catch {}
  };

  useEffect(() => {
    client
      .getVoiceModels()
      .then((res) => setVoiceModels(res.models || []))
      .catch(() => {});
    void loadMemories();
    void loadChromePermissions();
    void loadChromeExtStatus();
  }, [client, workspaceRoot]);

  useEffect(() => {
    void onRefreshCloudAccount();
  }, [client]);

  const loadAdminCodes = async () => {
    try {
      const res = await client.adminListCodes();
      setAdminCodes(res.codes || []);
    } catch {}
  };

  const loadAdminUsers = async (qOverride?: string, sortOverride?: string) => {
    setAdminUsersLoading(true);
    setAdminUsersError('');
    try {
      const res = await client.adminListUsers({
        q: qOverride !== undefined ? qOverride : adminUsersSearch,
        sort: sortOverride !== undefined ? sortOverride : adminUsersSort,
        limit: 100,
      });
      const fetchedUsers = res.users || [];
      setAdminUsers(fetchedUsers);
      if (fetchedUsers.length > 0) {
        const stillExists = fetchedUsers.some((u) => u.id === selectedAdminUserId);
        if (!selectedAdminUserId || !stillExists) {
          const selfEmail = (cloudAccount?.email || '').trim().toLowerCase();
          const autoTarget =
            fetchedUsers.find((u) => u.email.toLowerCase() !== selfEmail && u.total_chats > 0) ||
            fetchedUsers.find((u) => u.email.toLowerCase() !== selfEmail) ||
            fetchedUsers.find((u) => u.total_chats > 0) ||
            fetchedUsers[0];
          if (autoTarget) {
            void loadAdminUserChats(autoTarget.id, qOverride);
          }
        }
      }
    } catch (err: any) {
      setAdminUsersError(err?.message || 'Could not load users.');
    } finally {
      setAdminUsersLoading(false);
    }
  };

  const loadAdminUserChats = async (userId: string, qOverride?: string) => {
    setSelectedAdminUserId(userId);
    setAdminChatsLoading(true);
    setAdminDeviceNotice('');
    try {
      const detail = await client.adminGetUserChats(userId, {
        q: qOverride !== undefined ? qOverride : adminUsersSearch,
        limit: 100,
      });
      setSelectedUserDetail(detail);
    } catch (err: any) {
      setAdminUsersError(err?.message || 'Could not load user chat audit.');
    } finally {
      setAdminChatsLoading(false);
    }
  };

  const loadAdminAllChats = async (qOverride?: string) => {
    setAdminChatsLoading(true);
    setAdminUsersError('');
    try {
      const res = await client.adminListAllChats({
        q: qOverride !== undefined ? qOverride : adminUsersSearch,
        limit: 150,
      });
      setAllAuditChats(res.chats || []);
    } catch (err: any) {
      setAdminUsersError(err?.message || 'Could not load chat audit feed.');
    } finally {
      setAdminChatsLoading(false);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    setAdminDeviceNotice('');
    try {
      await client.adminRevokeDevice(deviceId);
      setAdminDeviceNotice(`Device ${deviceId.slice(0, 12)}... revoked.`);
      if (selectedAdminUserId) {
        await loadAdminUserChats(selectedAdminUserId);
      }
      await loadAdminUsers();
    } catch (err: any) {
      setAdminUsersError(err?.message || 'Could not revoke device.');
    }
  };

  useEffect(() => {
    if (cloudAccount?.is_admin) {
      void loadAdminCodes();
    } else {
      setAdminCodes([]);
      setAdminUsers([]);
      setSelectedUserDetail(null);
      setAllAuditChats([]);
    }
  }, [cloudAccount?.is_admin, client]);

  useEffect(() => {
    if (!cloudAccount?.is_admin) return;
    if (adminTab === 'users') {
      void loadAdminUsers();
      void loadAdminAllChats();
    }
  }, [cloudAccount?.is_admin, adminTab]);

  useEffect(() => {
    if (!cloudAccount?.is_admin || adminFocusNonce <= 0) return;
    if (initialAdminTab) {
      setAdminTab(initialAdminTab);
    }
    window.setTimeout(() => {
      adminCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  }, [cloudAccount?.is_admin, adminFocusNonce, initialAdminTab]);

  const handleSave = async () => {
    const scope = scopeTab === 'global' ? 'global' : `workspace:${workspaceRoot}`;
    const val = scopeTab === 'global' ? globalText : wsText;
    await onSavePrompt(scope, val);
    setSavedNotice(
      `${scopeTab === 'global' ? 'Global' : 'Workspace'} system prompt saved to local SQLite storage (persists across restarts).`,
    );
  };

  const handleExportDiag = async () => {
    const res = await client.req<{ diagnostics_json: string }>('/api/diagnostics/export');
    setDiagExport(res.diagnostics_json);
  };

  const handleRefreshQuota = async () => {
    setRefreshingAccount(true);
    try {
      await onRefreshCloudAccount();
      if (cloudAccount?.is_admin) {
        await loadAdminCodes();
      }
    } finally {
      setRefreshingAccount(false);
    }
  };

  const handleRedeemCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = redeemCodeInput.trim();
    if (!trimmed) return;
    setRedeemBusy(true);
    setRedeemMessage(null);
    try {
      const res = await client.redeemActivationCode(trimmed);
      if (res.account) {
        onCloudAccountUpdated(res.account);
      } else {
        await onRefreshCloudAccount();
      }
      setRedeemCodeInput('');
      setRedeemMessage({
        ok: true,
        text: `Plan activated: ${res.account?.plan_name || 'Updated'}!`,
      });
    } catch (err: any) {
      setRedeemMessage({
        ok: false,
        text: err?.message || 'Could not redeem activation code.',
      });
    } finally {
      setRedeemBusy(false);
    }
  };

  const handleAdminGrantPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = grantEmail.trim();
    if (!email) return;
    setGrantBusy(true);
    setGrantStatus(null);
    try {
      const daysNum = Math.min(3650, Math.max(1, parseInt(grantDays || '30', 10) || 30));
      const res = await client.adminGrantPlan({
        email,
        plan_code: grantPlan,
        duration_days: daysNum,
      });
      setGrantStatus({
        ok: true,
        text: `Assigned ${res.plan_code.toUpperCase()} to ${res.email} (${res.status}).`,
      });
      await onRefreshCloudAccount();
    } catch (err: any) {
      setGrantStatus({
        ok: false,
        text: err?.message || 'Failed to grant plan.',
      });
    } finally {
      setGrantBusy(false);
    }
  };

  const handleAdminGenerateCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setCodeBusy(true);
    setCodeError('');
    setCopiedCode(false);
    try {
      const daysNum = Math.min(3650, Math.max(1, parseInt(codeDays || '30', 10) || 30));
      const res = await client.adminGenerateCode({
        plan_code: codePlan,
        duration_days: daysNum,
        target_email: codeTargetEmail.trim() || undefined,
      });
      setGeneratedCode(res.code);
      await loadAdminCodes();
    } catch (err: any) {
      setCodeError(err?.message || 'Failed to generate activation code.');
    } finally {
      setCodeBusy(false);
    }
  };

  const handleCopyGeneratedCode = () => {
    if (!generatedCode) return;
    navigator.clipboard?.writeText(generatedCode).catch(() => {});
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const persistMemoryEntry = async () => {
    const isWorkspaceScope = memoryScope === 'workspace' && Boolean(workspaceRoot);
    setMemoryBusy(true);
    setMemoryNotice('');
    try {
      await client.saveMemory({
        scope: isWorkspaceScope ? 'workspace' : 'global',
        workspace_root: isWorkspaceScope && workspaceRoot ? workspaceRoot : undefined,
        key: memoryTitle.trim() || undefined,
        title: memoryTitle.trim() || memoryContent.trim().slice(0, 48),
        value: memoryContent.trim(),
        content: memoryContent.trim(),
      });
      setMemoryTitle('');
      setMemoryContent('');
      setMemoryRiskWarning(null);
      setMemoryNotice('Rule saved to Memory Brain.');
      await loadMemories();
    } catch (err: any) {
      setMemoryNotice(`Error: ${err?.message || 'Failed to save rule'}`);
    } finally {
      setMemoryBusy(false);
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memoryContent.trim()) return;
    const risks = scanContentForRisks(memoryContent);
    if (risks.length > 0 && !memoryRiskWarning) {
      setMemoryRiskWarning(risks);
      return;
    }
    await persistMemoryEntry();
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      await client.deleteMemory(id);
      setMemories((prev) => prev.filter((m) => m.id !== id));
    } catch {}
  };

  const visibleMemories = memories.filter((m) => {
    if (memoryFilter === 'global') return m.scope === 'global';
    if (memoryFilter === 'workspace') return m.scope.startsWith('workspace');
    return true;
  });

  const plansList = cloudAccount?.plans && cloudAccount.plans.length > 0 ? cloudAccount.plans : FALLBACK_PLANS;
  const isAccountSignedIn = cloudAccount ? Boolean(cloudAccount.signed_in) : Boolean(googleAuthStatus?.signed_in);
  const displayEmail = cloudAccount?.email || googleAuthStatus?.user?.email || '';
  const displayName = cloudAccount?.display_name || cloudAccount?.name || googleAuthStatus?.user?.name || '';
  const dailyLimit = cloudAccount?.daily_token_limit ?? 5_000_000;
  const tokensUsedToday = cloudAccount?.tokens_used_today ?? 0;
  const percentUsed =
    cloudAccount?.percent_used !== undefined &&
    cloudAccount?.percent_used !== null &&
    Number.isFinite(Number(cloudAccount.percent_used))
      ? Number(cloudAccount.percent_used)
      : dailyLimit > 0
        ? (tokensUsedToday / dailyLimit) * 100
        : 0;
  const clampedPercent = Math.min(100, Math.max(0, percentUsed));
  const tierFallbackImages: Record<string, number> = {
    basic: 3,
    pro: 20,
    max: 60,
    ultra: 200,
  };
  const dailyImageLimit =
    cloudAccount?.daily_image_limit ?? tierFallbackImages[cloudAccount?.plan_code || 'basic'] ?? 3;
  const imagesUsedToday = cloudAccount?.images_used_today ?? 0;
  const imagePercentUsed =
    cloudAccount?.image_percent_used !== undefined &&
    cloudAccount?.image_percent_used !== null &&
    Number.isFinite(Number(cloudAccount.image_percent_used))
      ? Number(cloudAccount.image_percent_used)
      : dailyImageLimit > 0
        ? (imagesUsedToday / dailyImageLimit) * 100
        : 0;
  const clampedImagePercent = Math.min(100, Math.max(0, imagePercentUsed));
  const tierFallbackDeepDiveMinutes: Record<string, number> = {
    basic: 10,
    pro: 60,
    max: 240,
    ultra: 600,
  };
  const dailyDeepDiveMinutesLimit =
    cloudAccount?.daily_deepdive_minutes_limit ??
    tierFallbackDeepDiveMinutes[cloudAccount?.plan_code || 'basic'] ??
    10;
  const dailyDeepDiveSecondsLimit =
    cloudAccount?.daily_deepdive_seconds_limit ?? dailyDeepDiveMinutesLimit * 60;
  const deepdiveSecondsUsedToday = cloudAccount?.deepdive_seconds_used_today ?? 0;
  const deepdiveMinutesUsedToday = Math.round((deepdiveSecondsUsedToday / 60) * 10) / 10;
  const deepdivePercentUsed =
    cloudAccount?.deepdive_percent_used !== undefined &&
    cloudAccount?.deepdive_percent_used !== null &&
    Number.isFinite(Number(cloudAccount.deepdive_percent_used))
      ? Number(cloudAccount.deepdive_percent_used)
      : dailyDeepDiveSecondsLimit > 0
        ? (deepdiveSecondsUsedToday / dailyDeepDiveSecondsLimit) * 100
        : 0;
  const clampedDeepDivePercent = Math.min(100, Math.max(0, deepdivePercentUsed));

  const isSectionVisible = (cat: SettingsCategoryId, keywords: string) => {
    const q = settingsSearch.trim().toLowerCase();
    if (q) return keywords.toLowerCase().includes(q);
    return activeCategory === 'all' || activeCategory === cat;
  };

  const settingsCategories: Array<{
    id: SettingsCategoryId;
    label: string;
    keywords: string;
    adminOnly?: boolean;
  }> = [
    { id: 'all', label: 'All Settings', keywords: 'all overview' },
    { id: 'account', label: 'Account', keywords: 'account quota plan upgrade redeem tier billing' },
    { id: 'security', label: 'Security & Permissions', keywords: 'security diagnostics export privacy' },
    { id: 'providers', label: 'Providers & Routing', keywords: 'admin providers routing users codes traces', adminOnly: true },
    { id: 'browser', label: 'Browser Integration', keywords: 'browser chrome inspector extension profile permissions' },
    { id: 'memory', label: 'Memory & System Prompt', keywords: 'memory brain rules system prompt global workspace' },
    { id: 'appearance', label: 'Appearance & Language', keywords: 'appearance theme light dark system language font motion' },
    { id: 'voice', label: 'Voice', keywords: 'voice stt tts microphone speaker deepdive' },
    { id: 'pet', label: 'Desktop Pet', keywords: 'desktop pet companion character restart' },
    { id: 'updates', label: 'Updates & Diagnostics', keywords: 'updates version diagnostics check install' },
  ];

  const installedVersionLabel =
    updateInfo?.latest_version || updateInfo?.current_version || APP_VERSION;

  return (
    <div className="view-scroll">
      <div className="view-container settings-opal-shell">
        <h2 style={{ margin: 0 }}>{t('settings.pageHeading')}</h2>
        <div className="settings-opal-layout">
          <aside className="settings-opal-nav" aria-label="Settings categories">
            <label className="settings-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                className="studio-input compact"
                data-testid="settings-search-input"
                placeholder="Search settings..."
                aria-label="Search settings"
                value={settingsSearch}
                onChange={(e) => setSettingsSearch(e.target.value)}
              />
            </label>
            <nav className="settings-nav-list">
              {settingsCategories
                .filter((cat) => !cat.adminOnly || cloudAccount?.is_admin === true)
                .map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    data-testid={`settings-cat-${cat.id}`}
                    className={`settings-nav-item ${activeCategory === cat.id && !settingsSearch.trim() ? 'active' : ''}`}
                    onClick={() => {
                      setSettingsSearch('');
                      setActiveCategory(cat.id);
                    }}
                  >
                    <span>{cat.label}</span>
                    {cat.adminOnly && <span className="admin-subtle-pill">Admin</span>}
                  </button>
                ))}
            </nav>
          </aside>
          <div className="settings-opal-content">

        {/* Account & Quota Card */}
        <div className="panel-card" data-testid="settings-quota-card" style={{ display: isSectionVisible('account', 'account daily quota plan tokens images deepdive') ? 'grid' : 'none', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <UserCheck size={16} color="var(--text-muted)" />
              <strong>{t('settings.accountQuotaTitle')}</strong>
              {isAccountSignedIn && (
                <>
                  <span className="badge blue" data-testid="cloud-plan-badge">
                    {cloudAccount?.plan_name || 'Basic'}
                  </span>
                  {cloudAccount?.is_unlimited && (
                    <span className="badge ok" data-testid="cloud-unlimited-badge">
                      <Crown size={11} /> Unlimited (Admin)
                    </span>
                  )}
                </>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="pill-btn"
                data-testid="cloud-account-refresh-btn"
                disabled={refreshingAccount}
                onClick={() => void handleRefreshQuota()}
              >
                <RefreshCw size={13} className={refreshingAccount ? 'studio-spin' : ''} /> {t('settings.refresh')}
              </button>
              <button
                type="button"
                className="pill-btn primary"
                data-testid="settings-google-auth-btn"
                onClick={onOpenGoogleAuth}
              >
                {isAccountSignedIn ? t('settings.manageAccount') : t('auth.signInGoogle')}
              </button>
            </div>
          </div>

          {!isAccountSignedIn ? (
            <div className="quota-signed-out-box" data-testid="quota-signed-out-prompt">
              <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                {t('settings.quotaSignInPrompt')}
              </div>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 10 }}>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <span>
                  Connected: <strong className="privacy-sensitive" style={{ color: 'var(--text)' }}>{displayEmail}</strong>
                  {displayName ? <span className="privacy-sensitive"> ({displayName})</span> : ''}
                </span>
                {cloudAccount?.plan_expires_at && (
                  <span className="badge">
                    Expires: {new Date(cloudAccount.plan_expires_at).toLocaleDateString()}
                  </span>
                )}
              </div>

              {cloudAccount?.is_unlimited ? (
                <div className="quota-meter-block" style={{ display: 'grid', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5 }}>
                    <span className="num-tabular privacy-sensitive">
                      {tokensUsedToday.toLocaleString()} tokens used today &middot; Unlimited quota active
                    </span>
                    <span className="badge ok">Unlimited (Admin)</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5 }} data-testid="image-quota-usage-numbers">
                    <span className="num-tabular privacy-sensitive">
                      {imagesUsedToday.toLocaleString()} images generated today &middot; Unlimited quota active
                    </span>
                    <span className="badge ok">Nano Banana</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5 }} data-testid="deepdive-quota-usage-numbers">
                    <span className="num-tabular privacy-sensitive">
                      {deepdiveMinutesUsedToday.toFixed(1)} min DeepDive used today &middot; Unlimited quota active
                    </span>
                    <span className="badge ok">DeepDive</span>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 10 }}>
                  <div className="quota-meter-block">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12.5, flexWrap: 'wrap' }}>
                      <span className="num-tabular privacy-sensitive" data-testid="quota-usage-numbers">
                        {tokensUsedToday.toLocaleString()} / {dailyLimit.toLocaleString()} tokens today
                      </span>
                      <strong
                        className="num-tabular privacy-sensitive"
                        data-testid="quota-percent-text"
                        style={{
                          color:
                            clampedPercent >= 95
                              ? 'var(--danger)'
                              : clampedPercent >= 75
                                ? 'var(--warn)'
                                : 'var(--accent-blue)',
                        }}
                      >
                        {percentUsed.toFixed(1)}%
                      </strong>
                    </div>
                    <div
                      className="quota-progress-track"
                      role="progressbar"
                      aria-label="Daily token quota usage"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(clampedPercent * 10) / 10}
                      data-testid="quota-progress-bar"
                    >
                      <div
                        className={`quota-progress-fill ${
                          clampedPercent >= 95 ? 'danger' : clampedPercent >= 75 ? 'warn' : ''
                        }`}
                        style={{ width: `${clampedPercent}%` }}
                      />
                    </div>
                  </div>

                  <div className="quota-meter-block">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12.5, flexWrap: 'wrap' }}>
                      <span className="num-tabular privacy-sensitive" data-testid="image-quota-usage-numbers">
                        {imagesUsedToday.toLocaleString()} / {dailyImageLimit.toLocaleString()} images today
                      </span>
                      <strong
                        className="num-tabular privacy-sensitive"
                        data-testid="image-quota-percent-text"
                        style={{
                          color:
                            clampedImagePercent >= 95
                              ? 'var(--danger)'
                              : clampedImagePercent >= 75
                                ? 'var(--warn)'
                                : 'var(--accent-blue)',
                        }}
                      >
                        {imagePercentUsed.toFixed(0)}%
                      </strong>
                    </div>
                    <div
                      className="quota-progress-track"
                      role="progressbar"
                      aria-label="Daily image quota usage"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(clampedImagePercent * 10) / 10}
                      data-testid="image-quota-progress-bar"
                    >
                      <div
                        className={`quota-progress-fill ${
                          clampedImagePercent >= 95 ? 'danger' : clampedImagePercent >= 75 ? 'warn' : ''
                        }`}
                        style={{ width: `${clampedImagePercent}%` }}
                      />
                    </div>
                  </div>

                  <div className="quota-meter-block">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12.5, flexWrap: 'wrap' }}>
                      <span className="num-tabular privacy-sensitive" data-testid="deepdive-quota-usage-numbers">
                        {deepdiveMinutesUsedToday.toFixed(1)} / {dailyDeepDiveMinutesLimit} min DeepDive today
                      </span>
                      <strong
                        className="num-tabular privacy-sensitive"
                        data-testid="deepdive-quota-percent-text"
                        style={{
                          color:
                            clampedDeepDivePercent >= 95
                              ? 'var(--danger)'
                              : clampedDeepDivePercent >= 75
                                ? 'var(--warn)'
                                : 'var(--accent-blue)',
                        }}
                      >
                        {deepdivePercentUsed.toFixed(0)}%
                      </strong>
                    </div>
                    <div
                      className="quota-progress-track"
                      role="progressbar"
                      aria-label="Daily DeepDive quota usage"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(clampedDeepDivePercent * 10) / 10}
                      data-testid="deepdive-quota-progress-bar"
                    >
                      <div
                        className={`quota-progress-fill ${
                          clampedDeepDivePercent >= 95 ? 'danger' : clampedDeepDivePercent >= 75 ? 'warn' : ''
                        }`}
                        style={{ width: `${clampedDeepDivePercent}%` }}
                      />
                    </div>
                  </div>
                </div>
              )}

              {cloudAccount?.cloud_error && (
                <div style={{ fontSize: 12, color: 'var(--warn)' }}>
                  Cloud sync notice: {cloudAccount.cloud_error}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Upgrade Plan Card */}
        <div className="panel-card" data-testid="settings-upgrade-plans-card" style={{ display: isSectionVisible('account', 'upgrade plan tiers basic pro max ultra uzs redeem code billing') ? 'grid' : 'none', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Crown size={16} color="var(--accent-blue)" />
              <strong>Upgrade Plan (UZS Tiers)</strong>
            </div>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Enter an activation code below to upgrade immediately
            </span>
          </div>

          <div className="plans-grid">
            {plansList.map((tier) => {
              const isCurrent = isAccountSignedIn && cloudAccount?.plan_code === tier.code;
              const limitLabel = `${formatTokensCompact(tier.daily_token_limit)} ${t('settings.tokensPerDay')}`;
              const imageCap =
                tier.daily_image_limit ?? tierFallbackImages[tier.code] ?? 3;
              const deepDiveCap =
                tier.daily_deepdive_minutes_limit ?? tierFallbackDeepDiveMinutes[tier.code] ?? 10;
              const cleanMult = formatTierMultiplier(tier.multiplier_label);
              const priceText =
                tier.code === 'basic' && (!tier.price_label || /^(tekin|free)$/i.test(tier.price_label.trim()))
                  ? t('settings.free')
                  : tier.price_label;
              return (
                <div
                  key={tier.code}
                  className={`plan-tier-card ${isCurrent ? 'active' : ''}`}
                  data-testid={`plan-tier-${tier.code}`}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <strong style={{ fontSize: 14 }}>{tier.name}</strong>
                    {isCurrent && <span className="badge ok">{t('common.active')}</span>}
                  </div>
                  <div className="privacy-sensitive" style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)', marginTop: 2 }}>
                    {priceText}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {limitLabel} &middot; {imageCap} {t('settings.imagesPerDay')} &middot; {deepDiveCap} {t('settings.deepDivePerDay')}
                    {cleanMult ? ` · ${cleanMult}` : ''}
                  </div>
                </div>
              );
            })}
          </div>

          <form
            data-testid="redeem-code-form"
            onSubmit={handleRedeemCode}
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
              paddingTop: 6,
              borderTop: '1px solid var(--border)',
            }}
          >
            <KeyRound size={15} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            <input
              className="studio-input privacy-sensitive"
              style={{ flex: 1, minWidth: 210 }}
              data-testid="redeem-code-input"
              placeholder="Paste 1-time activation code (e.g. GB-PRO-XXXX)..."
              value={redeemCodeInput}
              onChange={(e) => setRedeemCodeInput(e.target.value)}
            />
            <button
              type="submit"
              className="pill-btn primary"
              data-testid="redeem-code-btn"
              disabled={redeemBusy || !redeemCodeInput.trim()}
            >
              {redeemBusy ? 'Redeeming...' : 'Redeem Code'}
            </button>
          </form>

          {redeemMessage && (
            <div
              data-testid="redeem-code-status"
              style={{ fontSize: 12.5, color: redeemMessage.ok ? 'var(--ok)' : 'var(--danger)' }}
            >
              {redeemMessage.text}
            </div>
          )}
        </div>

        {/* Admin Console (visible ONLY for is_admin === true) */}
        {cloudAccount?.is_admin === true && (
          <div ref={adminCardRef} className="panel-card" data-testid="admin-plan-manager-card" style={{ display: isSectionVisible('providers', 'admin plan manager providers live routing users chats codes trace explorer') ? 'grid' : 'none', gap: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Crown size={16} color="var(--accent-blue)" />
                <strong>Admin Plan Manager &amp; Audit Console</strong>
                <span className="admin-subtle-pill">Admin</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div className="admin-console-tabs" data-testid="admin-console-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={adminTab === 'plan'}
                    data-testid="admin-tab-plan"
                    className={`admin-console-tab ${adminTab === 'plan' ? 'active' : ''}`}
                    onClick={() => setAdminTab('plan')}
                  >
                    <KeyRound size={13} />
                    <span>Plan &amp; Codes</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={adminTab === 'users'}
                    data-testid="admin-tab-users"
                    className={`admin-console-tab ${adminTab === 'users' ? 'active' : ''}`}
                    onClick={() => setAdminTab('users')}
                  >
                    <Users size={13} />
                    <span>Users &amp; Chats</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={adminTab === 'providers'}
                    data-testid="admin-tab-providers"
                    className={`admin-console-tab ${adminTab === 'providers' ? 'active' : ''}`}
                    onClick={() => setAdminTab('providers')}
                  >
                    <Server size={13} />
                    <span>Providers &amp; Security</span>
                  </button>
                </div>
                <span className="admin-subtle-pill">Admin Console</span>
              </div>
            </div>

            {adminTab === 'plan' && (
              <>

            {/* Direct Assign by Gmail */}
            <form
              onSubmit={handleAdminGrantPlan}
              style={{
                display: 'grid',
                gap: 8,
                padding: 12,
                borderRadius: 12,
                background: 'var(--chrome)',
                border: '1px solid var(--border)',
              }}
            >
              <strong style={{ fontSize: 12.5 }}>Direct Assign Plan by Gmail</strong>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  type="email"
                  required
                  className="studio-input privacy-sensitive"
                  style={{ flex: 1, minWidth: 200 }}
                  data-testid="admin-grant-email-input"
                  placeholder="user@gmail.com"
                  value={grantEmail}
                  onChange={(e) => setGrantEmail(e.target.value)}
                />
                <StudioSelect
                  ariaLabel="Admin Grant Plan"
                  testId="admin-grant-plan-select"
                  value={grantPlan}
                  onChange={setGrantPlan}
                  options={[
                    { value: 'basic', label: t('settings.basicFree') },
                    { value: 'pro', label: 'Pro (20k UZS)' },
                    { value: 'max', label: 'Max (100k UZS)' },
                    { value: 'ultra', label: 'Ultra (200k UZS)' },
                  ]}
                />
                <input
                  type="number"
                  min={1}
                  max={3650}
                  className="studio-input"
                  style={{ width: 88 }}
                  data-testid="admin-grant-days-input"
                  aria-label="Duration days"
                  value={grantDays}
                  onChange={(e) => setGrantDays(e.target.value)}
                />
                <button
                  type="submit"
                  className="pill-btn primary"
                  data-testid="admin-grant-plan-btn"
                  disabled={grantBusy || !grantEmail.trim()}
                >
                  {grantBusy ? 'Assigning...' : 'Assign Plan'}
                </button>
              </div>
              {grantStatus && (
                <div
                  data-testid="admin-grant-status"
                  style={{ fontSize: 12, color: grantStatus.ok ? 'var(--ok)' : 'var(--danger)' }}
                >
                  {grantStatus.text}
                </div>
              )}
            </form>

            {/* Generate 1-Time Activation Code */}
            <form
              onSubmit={handleAdminGenerateCode}
              style={{
                display: 'grid',
                gap: 8,
                padding: 12,
                borderRadius: 12,
                background: 'var(--chrome)',
                border: '1px solid var(--border)',
              }}
            >
              <strong style={{ fontSize: 12.5 }}>Generate 1-Time Activation Code</strong>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <StudioSelect
                  ariaLabel="Admin Code Plan"
                  testId="admin-code-plan-select"
                  value={codePlan}
                  onChange={setCodePlan}
                  options={[
                    { value: 'pro', label: 'Pro (20k UZS)' },
                    { value: 'max', label: 'Max (100k UZS)' },
                    { value: 'ultra', label: 'Ultra (200k UZS)' },
                  ]}
                />
                <input
                  type="email"
                  className="studio-input privacy-sensitive"
                  style={{ flex: 1, minWidth: 190 }}
                  data-testid="admin-code-target-email-input"
                  placeholder="Optional Gmail lock (leave blank for any user)"
                  value={codeTargetEmail}
                  onChange={(e) => setCodeTargetEmail(e.target.value)}
                />
                <input
                  type="number"
                  min={1}
                  max={3650}
                  className="studio-input"
                  style={{ width: 88 }}
                  data-testid="admin-code-days-input"
                  aria-label="Code validity days"
                  value={codeDays}
                  onChange={(e) => setCodeDays(e.target.value)}
                />
                <button
                  type="submit"
                  className="pill-btn primary"
                  data-testid="admin-generate-code-btn"
                  disabled={codeBusy}
                >
                  {codeBusy ? 'Generating...' : 'Generate 1-Time Code'}
                </button>
              </div>

              {generatedCode && (
                <div
                  data-testid="admin-generated-code-box"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '8px 10px',
                    borderRadius: 9,
                    background: 'var(--surface-elevated)',
                    border: '1px solid var(--border-strong)',
                    flexWrap: 'wrap',
                  }}
                >
                  <code className="privacy-sensitive" data-testid="admin-generated-code" style={{ fontSize: 13, fontWeight: 600 }}>
                    {generatedCode}
                  </code>
                  <button
                    type="button"
                    className="pill-btn"
                    data-testid="admin-copy-code-btn"
                    onClick={handleCopyGeneratedCode}
                  >
                    {copiedCode ? (
                      <>
                        <Check size={12} /> Copied
                      </>
                    ) : (
                      <>
                        <Copy size={12} /> Copy
                      </>
                    )}
                  </button>
                </div>
              )}

              {codeError && (
                <div style={{ fontSize: 12, color: 'var(--danger)' }}>{codeError}</div>
              )}
            </form>

            {/* Recent Generated Codes List */}
            <div style={{ display: 'grid', gap: 6 }}>
              <strong style={{ fontSize: 12.5 }}>Recent Activation Codes ({adminCodes.length})</strong>
              {adminCodes.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No activation codes generated yet.</div>
              ) : (
                <div className="admin-codes-list" data-testid="admin-codes-list">
                  {adminCodes.map((c) => (
                    <div key={c.id} className="admin-code-row" data-testid={`admin-code-row-${c.id}`}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                        <code className="privacy-sensitive">{c.code_preview}</code>
                        <span className="badge">{c.plan_code.toUpperCase()}</span>
                        <span className="badge">{c.duration_days}d</span>
                        {c.target_email && (
                          <span className="privacy-sensitive" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            Lock: {c.target_email}
                          </span>
                        )}
                      </div>
                      <span className={`badge ${c.redeemed_by_email ? 'warn' : 'ok'} ${c.redeemed_by_email ? 'privacy-sensitive' : ''}`}>
                        {c.redeemed_by_email ? `Redeemed by ${c.redeemed_by_email}` : 'Unused'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
              </>
            )}

            {adminTab === 'users' && (
              <div style={{ display: 'grid', gap: 12 }} data-testid="admin-users-panel">
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 180 }}>
                    <Search
                      size={13}
                      style={{
                        position: 'absolute',
                        left: 10,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        color: 'var(--text-muted)',
                      }}
                    />
                    <input
                      type="text"
                      className="studio-input privacy-sensitive"
                      style={{ width: '100%', paddingLeft: 30 }}
                      data-testid="admin-users-search"
                      placeholder="Search email, model, or prompt..."
                      value={adminUsersSearch}
                      onChange={(e) => setAdminUsersSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          void loadAdminAllChats(e.currentTarget.value);
                          void loadAdminUsers(e.currentTarget.value);
                          if (selectedAdminUserId) {
                            void loadAdminUserChats(selectedAdminUserId, e.currentTarget.value);
                          }
                        }
                      }}
                    />
                  </div>
                  <StudioSelect
                    compact
                    ariaLabel="Sort Users"
                    testId="admin-users-sort-select"
                    value={adminUsersSort}
                    onChange={(nextSort) => {
                      setAdminUsersSort(nextSort);
                      void loadAdminUsers(adminUsersSearch, nextSort);
                    }}
                    options={[
                      { value: 'last_active', label: 'Last Active' },
                      { value: 'tokens', label: 'Most Tokens' },
                      { value: 'chats', label: 'Most Chats' },
                      { value: 'email', label: 'Email A–Z' },
                      { value: 'newest', label: 'Newest' },
                    ]}
                  />
                  <div className="tab-bar">
                    <button
                      type="button"
                      className={`tab-btn ${adminChatsMode === 'user' ? 'active' : ''}`}
                      data-testid="admin-chats-mode-user"
                      onClick={() => setAdminChatsMode('user')}
                    >
                      By User ({adminUsers.length})
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${adminChatsMode === 'others' ? 'active' : ''}`}
                      data-testid="admin-chats-mode-others"
                      onClick={() => {
                        setAdminChatsMode('others');
                        void loadAdminAllChats();
                      }}
                    >
                      Other Users
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${adminChatsMode === 'all' ? 'active' : ''}`}
                      data-testid="admin-chats-mode-all"
                      onClick={() => {
                        setAdminChatsMode('all');
                        void loadAdminAllChats();
                      }}
                    >
                      All Chats ({allAuditChats.length})
                    </button>
                  </div>
                  <button
                    type="button"
                    className="pill-btn"
                    data-testid="admin-users-refresh-btn"
                    onClick={() => {
                      void loadAdminUsers();
                      void loadAdminAllChats();
                      if (selectedAdminUserId) void loadAdminUserChats(selectedAdminUserId);
                    }}
                  >
                    <RefreshCw size={12} className={adminUsersLoading || adminChatsLoading ? 'studio-spin' : ''} />
                    <span>Refresh</span>
                  </button>
                </div>

                {adminUsersError && (
                  <div style={{ fontSize: 12, color: 'var(--danger)' }}>
                    {adminUsersError}
                    {/(?:404|cannot get \/v1\/admin)/i.test(adminUsersError) && (
                      <span style={{ display: 'block', color: 'var(--text-muted)', marginTop: 3 }}>
                        Note: Deploy the latest <code>services/cloud</code> build to Render so live admin endpoints are active.
                      </span>
                    )}
                  </div>
                )}
                {adminDeviceNotice && (
                  <div style={{ fontSize: 12, color: 'var(--ok)' }}>{adminDeviceNotice}</div>
                )}

                {adminChatsMode === 'all' || adminChatsMode === 'others' ? (
                  (() => {
                    const selfEmail = (cloudAccount?.email || '').trim().toLowerCase();
                    const visibleFeedChats =
                      adminChatsMode === 'others'
                        ? allAuditChats.filter((c) => c.user_email.trim().toLowerCase() !== selfEmail)
                        : allAuditChats;
                    return (
                      <div className="admin-chat-audit-list" data-testid="admin-chat-audit-list">
                        {adminChatsLoading && visibleFeedChats.length === 0 ? (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Loading recent chats...</div>
                        ) : visibleFeedChats.length === 0 ? (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {adminChatsMode === 'others'
                              ? 'No chat turns recorded from other logged-in accounts yet.'
                              : 'No chat audit records yet.'}
                          </div>
                        ) : (
                          <>
                            {visibleFeedChats.slice(0, adminPageLimit).map((chat) => {
                              const routeLabel = formatStudioRouteLabel(chat.provider_tier) || chat.provider_tier;
                              return (
                                <div key={chat.id} className="admin-chat-audit-card" data-testid={`admin-chat-row-${chat.id}`}>
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                      <strong className="privacy-sensitive">{chat.user_email}</strong>
                                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                        {new Date(chat.created_at).toLocaleString()}
                                      </span>
                                    </div>
                                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                                      <span className="badge">{chat.model_id}</span>
                                      <span className="badge ok">{routeLabel}</span>
                                      <span className="badge num-tabular">{chat.total_tokens.toLocaleString()} tok</span>
                                      <span className="badge num-tabular">{chat.latency_ms}ms</span>
                                    </div>
                                  </div>
                                  <div>
                                    <span style={{ color: 'var(--text-muted)' }}>Prompt: </span>
                                    <span>{chat.user_message}</span>
                                  </div>
                                  <div>
                                    <span style={{ color: 'var(--text-muted)' }}>Response: </span>
                                    <span>{chat.assistant_response}</span>
                                  </div>
                                  {chat.reasoning_summary && (
                                    <details>
                                      <summary style={{ cursor: 'pointer', color: 'var(--text-muted)', fontSize: 11.5 }}>
                                        Reasoning summary
                                      </summary>
                                      <div style={{ marginTop: 4, color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>
                                        {chat.reasoning_summary}
                                      </div>
                                    </details>
                                  )}
                                </div>
                              );
                            })}
                            {visibleFeedChats.length > adminPageLimit && (
                              <button
                                type="button"
                                className="pill-btn"
                                data-testid="admin-chats-show-more-btn"
                                onClick={() => setAdminPageLimit((n) => n + 40)}
                              >
                                Show 40 more ({visibleFeedChats.length - adminPageLimit} remaining)
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <div className="admin-users-grid">
                    <div className="admin-user-list" data-testid="admin-users-list">
                      {adminUsersLoading && adminUsers.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Loading users...</div>
                      ) : adminUsers.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No matching users found.</div>
                      ) : (
                        adminUsers.map((u) => {
                          const isSelected = selectedAdminUserId === u.id;
                          return (
                            <button
                              key={u.id}
                              type="button"
                              data-testid={`admin-user-row-${u.id}`}
                              className={`admin-user-row ${isSelected ? 'selected' : ''}`}
                              onClick={() => void loadAdminUserChats(u.id)}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                <strong className="privacy-sensitive" style={{ fontSize: 12.5 }}>
                                  {u.email}
                                </strong>
                                <span className={`badge ${u.plan_code !== 'basic' ? 'ok' : ''}`}>
                                  {u.plan_code.toUpperCase()}
                                </span>
                              </div>
                              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-muted)' }}>
                                <span className="num-tabular">{u.total_chats} chats</span>
                                <span className="num-tabular">{u.tokens_used_today.toLocaleString()} tok today</span>
                                <span className="num-tabular">{u.active_devices} devices</span>
                                {u.last_client_app && <span>{u.last_client_app}</span>}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div style={{ display: 'grid', gap: 10 }}>
                      {!selectedUserDetail ? (
                        <div className="admin-chat-audit-card" style={{ color: 'var(--text-muted)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <MessageSquare size={14} />
                            <span>Select a logged-in user to inspect bound devices and full chat history.</span>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="admin-chat-audit-card" data-testid="admin-selected-user-header">
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                              <div>
                                <strong className="privacy-sensitive">{selectedUserDetail.user.email}</strong>
                                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                  {selectedUserDetail.user.display_name} · {selectedUserDetail.total_chats} recorded chats
                                </div>
                              </div>
                              <span className="badge">{selectedUserDetail.user.plan_code.toUpperCase()}</span>
                            </div>

                            {selectedUserDetail.devices.length > 0 && (
                              <div style={{ display: 'grid', gap: 5, marginTop: 4 }}>
                                <strong style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                  Signed-in Studio Devices ({selectedUserDetail.devices.length})
                                </strong>
                                {selectedUserDetail.devices.map((dev) => (
                                  <div
                                    key={dev.device_id}
                                    data-testid={`admin-device-row-${dev.device_id}`}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 6,
                                      padding: '5px 8px',
                                      borderRadius: 8,
                                      background: 'var(--surface)',
                                      border: '1px solid var(--border)',
                                    }}
                                  >
                                    <span style={{ fontSize: 11.5 }}>
                                      <code>{dev.device_id.slice(0, 14)}</code> · {dev.client_app}/{dev.client_version}
                                    </span>
                                    {dev.revoked_at ? (
                                      <span className="badge danger">Revoked</span>
                                    ) : (
                                      <button
                                        type="button"
                                        className="pill-btn danger"
                                        data-testid={`admin-revoke-device-${dev.device_id}`}
                                        onClick={() => void handleRevokeDevice(dev.device_id)}
                                      >
                                        <Lock size={11} /> Revoke
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="admin-chat-audit-list" data-testid="admin-chat-audit-list">
                            {selectedUserDetail.chats.length === 0 ? (
                              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                No chat turns recorded for this user yet.
                              </div>
                            ) : (
                              selectedUserDetail.chats.map((chat) => {
                                const routeLabel = formatStudioRouteLabel(chat.provider_tier) || chat.provider_tier;
                                return (
                                  <div key={chat.id} className="admin-chat-audit-card" data-testid={`admin-chat-row-${chat.id}`}>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                        {new Date(chat.created_at).toLocaleString()}
                                      </span>
                                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                        <span className="badge">{chat.model_id}</span>
                                        <span className="badge ok">{routeLabel}</span>
                                        {chat.client_app && <span className="badge">{chat.client_app}</span>}
                                        <span className="badge num-tabular">{chat.total_tokens.toLocaleString()} tok</span>
                                      </div>
                                    </div>
                                    <div>
                                      <span style={{ color: 'var(--text-muted)' }}>User: </span>
                                      <span>{chat.user_message}</span>
                                    </div>
                                    <div>
                                      <span style={{ color: 'var(--text-muted)' }}>Assistant: </span>
                                      <span>{chat.assistant_response}</span>
                                    </div>
                                    {chat.reasoning_summary && (
                                      <details>
                                        <summary style={{ cursor: 'pointer', color: 'var(--text-muted)', fontSize: 11.5 }}>
                                          Reasoning summary
                                        </summary>
                                        <div style={{ marginTop: 4, color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>
                                          {chat.reasoning_summary}
                                        </div>
                                      </details>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {adminTab === 'providers' && (
              <div style={{ display: 'grid', gap: 12 }} data-testid="admin-providers-panel">
                <AdminLiveRoutingPanel client={client} />
              </div>
            )}
          </div>
        )}

        <div className="panel-card" data-testid="settings-memory-brain-card" style={{ display: isSectionVisible('memory', 'memory brain rules global workspace') ? 'grid' : 'none', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Brain size={16} color="var(--accent-blue)" />
              <strong>{t('settings.memoryBrainTitle')}</strong>
            </div>
            <div className="tab-bar">
              {(['all', 'global', 'workspace'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`tab-btn ${memoryFilter === f ? 'active' : ''}`}
                  data-testid={`memory-filter-${f}`}
                  onClick={() => setMemoryFilter(f)}
                >
                  {f === 'all' ? `All (${memories.length})` : f === 'global' ? 'Global' : 'Workspace'}
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={handleAddMemory} style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                className="studio-input"
                style={{ flex: '1 1 180px' }}
                data-testid="memory-title-input"
                placeholder="Rule title (e.g. Strict TypeScript)"
                value={memoryTitle}
                onChange={(e) => setMemoryTitle(e.target.value)}
              />
              <StudioSelect
                ariaLabel="Memory Scope"
                testId="memory-scope-select"
                value={memoryScope}
                onChange={(v) => setMemoryScope(v as 'global' | 'workspace')}
                options={[
                  { value: 'global', label: 'Global Memory' },
                  {
                    value: 'workspace',
                    label: workspaceRoot ? 'Workspace Memory' : 'Workspace (No folder)',
                  },
                ]}
              />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                className="studio-input"
                style={{ flex: 1, minWidth: 220 }}
                data-testid="memory-content-input"
                placeholder="Persistent rule or /learn instruction..."
                value={memoryContent}
                onChange={(e) => {
                  setMemoryContent(e.target.value);
                  setMemoryRiskWarning(null);
                }}
              />
              <button
                type="submit"
                className="pill-btn primary"
                data-testid="memory-add-btn"
                disabled={memoryBusy || !memoryContent.trim()}
              >
                <Plus size={13} /> {memoryBusy ? 'Saving...' : 'Save Rule'}
              </button>
            </div>
          </form>

          {memoryRiskWarning && (
            <div className="safety-warning-banner" data-testid="memory-safety-warning">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={14} color="var(--warn)" />
                <strong>Sensitive data detected before saving to Memory Brain</strong>
              </div>
              <div style={{ fontSize: 12 }}>
                {memoryRiskWarning.map((r) => `${r.label} (${r.snippet})`).join(' · ')}
              </div>
              <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                <button type="button" className="pill-btn" onClick={() => setMemoryRiskWarning(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="pill-btn primary"
                  onClick={() => void persistMemoryEntry()}
                >
                  Save Anyway
                </button>
              </div>
            </div>
          )}

          {memoryNotice && (
            <div style={{ fontSize: 12, color: memoryNotice.startsWith('Error') ? 'var(--danger)' : 'var(--ok)' }}>
              {memoryNotice}
            </div>
          )}

          <div data-testid="memory-list" style={{ display: 'grid', gap: 6 }}>
            {visibleMemories.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                No rules stored yet. Use <code>/learn &lt;rule&gt;</code> in chat or add one above.
              </div>
            ) : (
              visibleMemories.map((m) => {
                const memTitle = m.title || m.key || 'Rule';
                const memContent = m.content ?? m.value ?? '';
                return (
                <div key={m.id} className="admin-code-row" data-testid={`memory-row-${m.id}`}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className={`badge ${m.scope === 'global' ? 'blue' : ''}`}>
                        {m.scope === 'global' ? 'Global' : 'Workspace'}
                      </span>
                      <strong>{memTitle}</strong>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 3 }}>
                      {memContent}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="pill-btn"
                    aria-label={`Delete memory ${memTitle}`}
                    data-testid={`memory-delete-${m.id}`}
                    onClick={() => void handleDeleteMemory(m.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                );
              })
            )}
          </div>
        </div>

        <div className="panel-card" data-testid="settings-browser-permissions-card" style={{ display: isSectionVisible('browser', 'browser chrome profile permissions allow ask deny detect clone') ? 'grid' : 'none', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Globe size={16} color="var(--accent-blue)" />
              <strong>{t('settings.browserPermTitle')}</strong>
            </div>
            <button
              type="button"
              className="pill-btn"
              data-testid="settings-detect-chrome-btn"
              disabled={chromePermBusy}
              onClick={async () => {
                setChromePermBusy(true);
                setChromePermNotice('');
                try {
                  const res = await client.discoverBrowserProfiles();
                  const detected = res.profiles || [];
                  setBrowserProfiles((prev) => mergeBrowserProfilesById(prev, detected));
                  if (detected.some((p) => p.is_detected)) {
                    setShowDetectedProfiles(true);
                  }
                  setChromePermNotice(`Detected ${detected.length} browser profile(s).`);
                } catch (err: any) {
                  setChromePermNotice(`Error: ${err?.message || 'Failed to detect browsers'}`);
                } finally {
                  setChromePermBusy(false);
                }
              }}
            >
              <Search size={13} /> {chromePermBusy ? t('common.loading') : t('bots.detectProfiles')}
            </button>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {t('settings.browserPermDesc')}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="text"
              className="studio-input compact"
              style={{ flex: '1 1 220px' }}
              data-testid="settings-browser-search-input"
              aria-label={t('settings.browserSearchPlaceholder')}
              placeholder={t('settings.browserSearchPlaceholder')}
              value={browserSearchQuery}
              onChange={(e) => setBrowserSearchQuery(e.target.value)}
            />
          </div>
          {chromePermNotice && (
            <div style={{ fontSize: 12, color: chromePermNotice.startsWith('Error') ? 'var(--danger)' : 'var(--ok)' }}>
              {chromePermNotice}
            </div>
          )}
          {(() => {
            const q = deferredBrowserSearch.trim().toLowerCase();
            const filtered = filteredBrowserProfiles;
            const studioProfs = filtered.filter((p) => !p.is_detected);
            const detectedProfs = filtered.filter((p) => Boolean(p.is_detected));
            const matrixActors: { id: string; name: string }[] = [
              { id: 'direct_model', name: 'Direct AI' },
              { id: 'deepdive', name: 'DeepDive' },
              ...botsList.filter((b) => b.id !== 'direct_model' && b.id !== 'deepdive'),
            ];

            const renderProfileCard = (prof: BrowserProfileRecord) => (
              <div
                key={prof.id}
                data-testid={`settings-profile-row-${prof.id}`}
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
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{prof.name}</strong>
                    {prof.browser_family && <span className="badge">{prof.browser_family}</span>}
                    {prof.is_detected && <span className="badge blue">Detected</span>}
                    {prof.kind === 'user_chrome_clone' && <span className="badge ok">Safe Copy</span>}
                    {prof.account_email && (
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{prof.account_email}</span>
                    )}
                  </div>
                  {prof.is_detected && (
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ minHeight: 24, fontSize: 11 }}
                      data-testid={`settings-clone-profile-${prof.id}`}
                      disabled={chromePermBusy}
                      onClick={async () => {
                        setChromePermBusy(true);
                        try {
                          const cloned = await client.cloneBrowserProfile(prof.id);
                          await loadChromePermissions();
                          setChromePermNotice(`Cloned safe automation copy: ${cloned.profile.name}`);
                        } catch (err: any) {
                          setChromePermNotice(`Error: ${err?.message || 'Clone failed'}`);
                        } finally {
                          setChromePermBusy(false);
                        }
                      }}
                    >
                      <Copy size={11} /> {t('browser.cloneProfile')}
                    </button>
                  )}
                </div>
                {matrixActors.length > 0 && (
                  <div className="browser-perm-table-wrap">
                    <table className="analytics-table browser-perm-table" data-testid={`settings-perm-table-${prof.id}`}>
                      <thead>
                        <tr>
                          <th>Bot</th>
                          <th>Desired</th>
                          <th>Effective</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {matrixActors.map((b) => {
                          const rec = allPerms.find((p) => p.bot_id === b.id && p.profile_id === prof.id);
                          const fallback: BotBrowserPermissionValue =
                            b.id === 'deepdive' || prof.is_detected ? 'ask' : 'allow';
                          const desiredVal: BotBrowserPermissionValue =
                            ((rec?.desired || rec?.permission) as BotBrowserPermissionValue) ||
                            fallback;
                          const effectiveVal: BotBrowserPermissionValue =
                            ((rec?.effective || permsLookupMap.get(`${b.id}\0${prof.id}`)) as BotBrowserPermissionValue) ||
                            fallback;
                          const statusVal =
                            rec?.status ||
                            (effectiveVal === 'deny'
                              ? 'denied'
                              : effectiveVal === 'ask'
                                ? 'pending'
                                : 'active');
                          const statusTone =
                            statusVal === 'active'
                              ? 'ok'
                              : statusVal === 'denied'
                                ? 'danger'
                                : '';
                          return (
                            <tr key={b.id}>
                              <td>{b.name}</td>
                              <td>
                                <div className="tab-bar" role="group" aria-label={`${b.name} access to ${prof.name}`}>
                                  {(['allow', 'ask', 'deny'] as BotBrowserPermissionValue[]).map((pval) => (
                                    <button
                                      key={pval}
                                      type="button"
                                      className={`tab-btn ${desiredVal === pval ? 'active' : ''}`}
                                      data-testid={`settings-perm-${b.id}-${prof.id}-${pval}`}
                                      disabled={chromePermBusy}
                                      onClick={async () => {
                                        setChromePermBusy(true);
                                        setChromePermNotice('');
                                        try {
                                          await client.setBotBrowserPermission(b.id, {
                                            profile_id: prof.id,
                                            permission: pval,
                                            granted_by: 'settings_matrix',
                                          });
                                          await loadChromePermissions();
                                        } catch (err: any) {
                                          setChromePermNotice(`Error: ${err?.message || 'Failed to update permission'}`);
                                        } finally {
                                          setChromePermBusy(false);
                                        }
                                      }}
                                    >
                                      {pval === 'allow'
                                        ? t('settings.permAllow')
                                        : pval === 'ask'
                                          ? t('settings.permAsk')
                                          : t('settings.permDeny')}
                                    </button>
                                  ))}
                                </div>
                              </td>
                              <td style={{ textTransform: 'capitalize' }}>{effectiveVal}</td>
                              <td>
                                <span className={`badge ${statusTone}`} style={{ textTransform: 'capitalize' }}>
                                  {statusVal}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );

            const showDetected = showDetectedProfiles || q.length > 0 || detectedProfs.length <= 4;

            return (
              <div style={{ display: 'grid', gap: 10 }}>
                {studioProfs.map(renderProfileCard)}
                {detectedProfs.length > 0 && (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <button
                      type="button"
                      className="pill-btn"
                      data-testid="settings-toggle-detected-profiles-btn"
                      aria-expanded={showDetected}
                      onClick={() => setShowDetectedProfiles((v) => !v)}
                      style={{ justifySelf: 'start', minHeight: 28, fontSize: 12 }}
                    >
                      {showDetected ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>
                        {t('settings.chromeDetectedGroup')} ({detectedProfs.length})
                      </span>
                    </button>
                    {showDetected && detectedProfs.map(renderProfileCard)}
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        <div className="panel-card" data-testid="settings-chrome-extension-card" style={{ display: isSectionVisible('browser', 'chrome inspector extension remote debugging connected ready disconnected') ? 'grid' : 'none', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Puzzle size={16} color="var(--text-muted)" />
              <strong>{t('settings.chromeExtTitle')}</strong>
              <span
                className={`badge ${
                  chromeExtStatus?.effective_connected || chromeExtStatus?.bridge?.connected || chromeExtStatus?.remote_debugging?.connected
                    ? 'ok'
                    : ''
                }`}
                data-testid="chrome-ext-connection-badge"
              >
                {chromeExtStatus?.bridge?.connected || chromeExtStatus?.remote_debugging?.connected
                  ? 'Connected'
                  : chromeExtStatus?.remote_debugging?.available
                    ? 'Ready'
                    : 'Disconnected'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {chromeExtStatus?.remote_debugging?.available &&
                !chromeExtStatus?.remote_debugging?.connected && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 28, fontSize: 12 }}
                    data-testid="chrome-remote-debug-connect-btn"
                    disabled={chromeExtBusy}
                    onClick={async () => {
                      setChromeExtBusy(true);
                      setChromeExtNotice('');
                      try {
                        const res = await client.connectChromeRemoteDebugging();
                        setChromeExtStatus(res);
                        setChromeExtNotice(
                          res.remote_debugging?.connected
                            ? `Connected to Chrome Remote Debugging (port ${res.remote_debugging.port ?? ''}).`
                            : 'Chrome did not accept the connection yet. Approve the prompt in Chrome if shown, then retry.',
                        );
                      } catch (err: any) {
                        setChromeExtNotice(`Error: ${err?.message || 'Chrome connection failed'}`);
                      } finally {
                        setChromeExtBusy(false);
                      }
                    }}
                  >
                    <Globe size={12} /> Connect Chrome
                  </button>
                )}
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 28, fontSize: 12 }}
                onClick={() => void loadChromeExtStatus()}
              >
                <RefreshCw size={12} /> Refresh
              </button>
            </div>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {t('settings.chromeExtDesc')}
          </div>

          {(chromeExtStatus?.bridge?.connected && chromeExtStatus.bridge.active_title) ? (
            <div style={{ fontSize: 12, color: 'var(--ok)', background: 'var(--chrome)', padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)' }}>
              Active tab (Extension): <strong>{chromeExtStatus.bridge.active_title}</strong> ({chromeExtStatus.bridge.active_url || ''})
            </div>
          ) : chromeExtStatus?.remote_debugging?.connected ? (
            <div style={{ fontSize: 12, color: 'var(--ok)', background: 'var(--chrome)', padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)' }}>
              Active tab (Chrome Remote Debugging): <strong>{chromeExtStatus.remote_debugging.active_title || 'Connected'}</strong> ({chromeExtStatus.remote_debugging.active_url || `port ${chromeExtStatus.remote_debugging.port}`})
            </div>
          ) : null}

          {chromeExtStatus?.extension_dir && (
            <div
              className="privacy-sensitive"
              style={{
                fontSize: 11.5,
                fontFamily: 'var(--font-mono)',
                padding: '6px 10px',
                borderRadius: 8,
                background: 'var(--chrome)',
                border: '1px solid var(--border)',
                color: 'var(--text-muted)',
                wordBreak: 'break-all',
              }}
              data-testid="chrome-ext-dir-path"
            >
              {chromeExtStatus.extension_dir}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {browserProfiles.length > 0 && (
              <StudioSelect
                compact
                ariaLabel="Target Chrome Profile"
                value={chromeExtProfileId || browserProfiles[0]?.id || ''}
                onChange={(val) => setChromeExtProfileId(val)}
                options={browserProfiles.map((p) => ({
                  value: p.id,
                  label: `${p.name}${p.profile_directory ? ` (${p.profile_directory})` : ''}`,
                }))}
              />
            )}
            <button
              type="button"
              className="pill-btn primary"
              data-testid="chrome-ext-install-launch-btn"
              disabled={chromeExtBusy}
              onClick={async () => {
                setChromeExtBusy(true);
                setChromeExtNotice('');
                try {
                  const res = await client.extractChromeExtension({
                    profile_id: chromeExtProfileId || browserProfiles[0]?.id || undefined,
                    launch_chrome: true,
                    mode: 'extension',
                  });
                  if (res.extension_dir && navigator.clipboard) {
                    await navigator.clipboard.writeText(res.extension_dir).catch(() => {});
                  }
                  await loadChromeExtStatus();
                  setChromeExtNotice(
                    res.message || `Extension prepared at ${res.extension_dir}`,
                  );
                } catch (err: any) {
                  setChromeExtNotice(`Error: ${err?.message || 'Extension launch failed'}`);
                } finally {
                  setChromeExtBusy(false);
                }
              }}
            >
              <Globe size={13} /> {t('settings.chromeExtInstall')}
            </button>
            <button
              type="button"
              className="pill-btn"
              data-testid="chrome-remote-debug-btn"
              disabled={chromeExtBusy}
              onClick={async () => {
                setChromeExtBusy(true);
                setChromeExtNotice('');
                try {
                  const res = await client.extractChromeExtension({
                    profile_id: chromeExtProfileId || browserProfiles[0]?.id || undefined,
                    launch_chrome: true,
                    mode: 'remote_debugging',
                  });
                  await loadChromeExtStatus();
                  setChromeExtNotice(
                    res.message || 'Opened chrome://inspect/#remote-debugging in your selected Chrome profile.',
                  );
                } catch (err: any) {
                  setChromeExtNotice(`Error: ${err?.message || 'Failed to open Chrome Remote Debugging'}`);
                } finally {
                  setChromeExtBusy(false);
                }
              }}
            >
              <Terminal size={13} /> {t('settings.chromeDebugTitle')}
            </button>
            <button
              type="button"
              className="pill-btn"
              data-testid="chrome-ext-copy-path-btn"
              onClick={async () => {
                let targetPath = chromeExtStatus?.extension_dir || '';
                if (!targetPath) {
                  try {
                    const res = await client.extractChromeExtension({ launch_chrome: false });
                    targetPath = res.extension_dir;
                    await loadChromeExtStatus();
                  } catch {}
                }
                if (targetPath && navigator.clipboard) {
                  await navigator.clipboard.writeText(targetPath).catch(() => {});
                  setChromeExtCopied(true);
                  window.setTimeout(() => setChromeExtCopied(false), 1800);
                }
              }}
            >
              {chromeExtCopied ? <Check size={13} /> : <Copy size={13} />}{' '}
              {chromeExtCopied ? 'Copied Path' : t('settings.chromeExtCopyPath')}
            </button>
          </div>

          {chromeExtNotice && (
            <div style={{ fontSize: 12, color: chromeExtNotice.startsWith('Error') ? 'var(--danger)' : 'var(--text-muted)', lineHeight: 1.45 }}>
              {chromeExtNotice}
            </div>
          )}
        </div>

        <div className="panel-card" data-testid="settings-updates-card" style={{ display: isSectionVisible('updates', 'updates version check install diagnostics') ? 'grid' : 'none', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Download size={16} color="var(--accent-blue)" />
              <strong>{t('settings.updatesTitle')}</strong>
              <span className="badge blue num-tabular" data-testid="settings-version-badge">
                v{installedVersionLabel}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="pill-btn"
                data-testid="settings-check-updates-btn"
                disabled={checkingUpdates}
                onClick={async () => {
                  setUpdateCheckDone(false);
                  await onCheckUpdates?.();
                  setUpdateCheckDone(true);
                }}
              >
                <RefreshCw size={13} className={checkingUpdates ? 'studio-spin' : ''} />{' '}
                {checkingUpdates ? t('settings.checkingUpdates') : t('settings.checkUpdates')}
              </button>
              {updateInfo?.has_update && (
                <button
                  type="button"
                  className="pill-btn primary"
                  data-testid="settings-install-update-btn"
                  disabled={installingUpdate}
                  onClick={() => void onInstallUpdate?.()}
                >
                  <RotateCw size={13} className={installingUpdate ? 'studio-spin' : ''} />{' '}
                  {installingUpdate
                    ? 'Updating...'
                    : `Restart & Update (v${updateInfo.latest_version})`}
                </button>
              )}
            </div>
          </div>

          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }} data-testid="settings-update-status">
            {updateInfo?.error ? (
              <span style={{ color: 'var(--danger)' }}>
                Update check failed: {updateInfo.error}
              </span>
            ) : updateInfo?.has_update ? (
              <span style={{ color: 'var(--ok)' }}>
                Update <strong>v{updateInfo.latest_version}</strong> is available
                {(() => {
                  const summary = formatUpdateNotesSummary(updateInfo.notes, 220);
                  return summary ? ` — ${summary}` : '.';
                })()}
              </span>
            ) : updateCheckDone ? (
              <span>You are on the latest version (v{installedVersionLabel}).</span>
            ) : (
              <span>Automatic background update checks run cleanly on launch.</span>
            )}
          </div>
        </div>

        <div className="panel-card" style={{ display: isSectionVisible('memory', 'system prompt global workspace instructions') ? 'grid' : 'none', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <strong>{t('settings.systemPromptTitle')}</strong>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`pill-btn ${scopeTab === 'global' ? 'primary' : ''}`}
                onClick={() => setScopeTab('global')}
              >
                Global
              </button>
              <button
                type="button"
                className={`pill-btn ${scopeTab === 'workspace' ? 'primary' : ''}`}
                disabled={!workspaceRoot}
                onClick={() => setScopeTab('workspace')}
              >
                Workspace
              </button>
            </div>
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Active scope:{' '}
            <code className={scopeTab === 'workspace' && workspaceRoot ? 'privacy-sensitive' : ''}>
              {scopeTab === 'global' ? 'global' : workspaceRoot || 'No workspace selected'}
            </code>
          </div>

          <textarea
            data-testid="settings-system-prompt-input"
            rows={5}
            value={scopeTab === 'global' ? globalText : wsText}
            onChange={(e) => (scopeTab === 'global' ? setGlobalText(e.target.value) : setWsText(e.target.value))}
            style={{ width: '100%', padding: 10, borderRadius: 10, border: '1px solid var(--border)', fontFamily: 'inherit' }}
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: 'var(--ok)' }} data-testid="settings-saved-notice">{savedNotice}</span>
            <button type="button" className="pill-btn primary" data-testid="settings-save-prompt-btn" onClick={handleSave}>
              <Save size={14} /> Save
            </button>
          </div>
        </div>

        <div className="panel-card" data-testid="settings-language-card" style={{ display: isSectionVisible('appearance', 'language english uzbek russian locale') ? 'grid' : 'none', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Globe size={16} color="var(--text-muted)" />
              <strong>{t('settings.languageTitle')}</strong>
            </div>
            <span className="badge ok">
              {SUPPORTED_LOCALES.find((l) => l.id === locale)?.nativeLabel || 'English'}
            </span>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {t('settings.languageDesc')}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {SUPPORTED_LOCALES.map((loc) => (
              <button
                key={loc.id}
                type="button"
                className={`pill-btn ${locale === loc.id ? 'primary' : ''}`}
                data-testid={`settings-lang-${loc.id}`}
                onClick={() => {
                  const changed = loc.id !== locale;
                  setLocale(loc.id);
                  void client
                    .req('/api/settings', {
                      method: 'PUT',
                      body: JSON.stringify({ scope: 'global', key: 'ui_locale', value: loc.id }),
                    })
                    .catch(() => {});
                  if (changed) {
                    setRestartPromptLocale(loc.id);
                  }
                }}
              >
                <span style={{ fontWeight: 600 }}>{loc.flagCode}</span>
                <span>{loc.nativeLabel}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="panel-card" style={{ display: isSectionVisible('appearance', 'appearance theme light dark system font size reduced motion festive winter') ? 'grid' : 'none', gap: 10 }}>
          <strong>{t('settings.appearanceTitle')}</strong>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <div
              className="tab-bar theme-segmented-control"
              role="radiogroup"
              aria-label="Theme"
              data-testid="settings-theme-switcher"
            >
              {(
                [
                  { id: 'light', label: 'Light', icon: <Sun size={12} /> },
                  { id: 'dark', label: 'Dark', icon: <Moon size={12} /> },
                  { id: 'system', label: 'System', icon: <Monitor size={12} /> },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={effectiveThemePref === opt.id}
                  data-testid={`settings-theme-${opt.id}`}
                  className={`tab-btn ${effectiveThemePref === opt.id ? 'active' : ''}`}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  onClick={() => handleSelectTheme(opt.id)}
                >
                  {opt.icon}
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Font Family:</span>
              <StudioSelect
                compact
                ariaLabel="Font Family"
                value={fontMode}
                onChange={(val) => onChangeAppearance('font_mode', val)}
                options={[
                  { value: 'sans', label: 'Inter (UI Sans)' },
                  { value: 'serif', label: 'Source Serif 4 (Long Docs)' },
                  { value: 'mono', label: 'JetBrains Mono (Code)' },
                ]}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Font Size:</span>
              <StudioSelect
                compact
                ariaLabel="Font Size"
                value={fontSize}
                onChange={(val) => onChangeAppearance('font_size', val)}
                options={[
                  { value: '13px', label: '13 px' },
                  { value: '14px', label: '14 px (Default)' },
                  { value: '15px', label: '15 px' },
                  { value: '16px', label: '16 px' },
                ]}
              />
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={reducedMotion}
                onChange={(e) => onChangeAppearance('reduced_motion', String(e.target.checked))}
              />
              <span>Reduced motion</span>
            </label>
            {onWinter && <label style={{ display: 'flex', gap: 6 }}>
              <input type="checkbox" checked={winter} onChange={e => onWinter(e.target.checked)} />
              Snow, frost and festive hats
            </label>}
          </div>
        </div>

        <div className="panel-card" style={{ display: isSectionVisible('security', 'security diagnostics export dpapi redacted') ? 'grid' : 'none', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={16} color="var(--text-muted)" />
            <strong>{t('settings.securityExportTitle')}</strong>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            All credentials and OAuth tokens are encrypted via Windows DPAPI and automatically redacted from exported diagnostics.
          </div>
          <div>
            <button type="button" className="pill-btn" data-testid="export-diagnostics-btn" onClick={handleExportDiag}>
              <Download size={14} /> Export Diagnostics (Redacted)
            </button>
          </div>
          {diagExport && (
            <pre className="diff-view privacy-sensitive" data-testid="diagnostics-output">{diagExport}</pre>
          )}
        </div>

        <div className="panel-card" style={{ display: isSectionVisible('voice', 'voice mode speech stt tts speaker') ? 'grid' : 'none', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Volume2 size={16} color="var(--text-muted)" />
              <strong>{t('settings.voiceModeTitle')}</strong>
            </div>
            <span className="badge ok">Studio Voice</span>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            Speak with Push-to-Talk microphone and click Listen on any assistant message to synthesize natural speech.
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            <label style={{ display: 'grid', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>TTS Model</span>
              <StudioSelect
                ariaLabel="Voice TTS Model"
                value={voiceModel}
                onChange={(nextModel) => {
                  const found = voiceModels.find((m) => m.id === nextModel);
                  onChangeVoice?.(nextModel, found?.default_voice || 'default');
                }}
                options={
                  voiceModels.length > 0
                    ? voiceModels.map((m) => ({ value: m.id, label: m.label }))
                    : [
                        { value: 'heygen/heygen-voice-1-turbo', label: 'HeyGen Voice Turbo (Free)' },
                        { value: 'fish-audio/s2.1-pro', label: 'Fish Audio S2.1 Pro Free' },
                      ]
                }
              />
            </label>

            <label style={{ display: 'grid', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Speaker Voice</span>
              <StudioSelect
                ariaLabel="Speaker Voice"
                value={voiceName}
                onChange={(nextVoice) => onChangeVoice?.(voiceModel, nextVoice)}
                options={(
                  voiceModels.find((m) => m.id === voiceModel)?.voices || [
                    'nadine',
                    'tabitha',
                    'bram',
                    'gareth',
                    'noelle',
                    'meredith',
                    'sabrina',
                    'lucian',
                    'weston',
                    'vincent',
                  ]
                ).map((v) => ({ value: v, label: v }))}
              />
            </label>
          </div>
        </div>

        <div className="panel-card" style={{ display: isSectionVisible('pet', 'desktop pet companion character studio restart app') ? 'grid' : 'none', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bot size={16} color="var(--text-muted)" />
              <strong>{t('settings.petCompanionTitle')}</strong>
            </div>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {t('settings.petCompanionDesc')}
                  {onTogglePet && <CharacterStudio />}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {onTogglePet && (
              <button
                type="button"
                className={`pill-btn ${petVisible ? 'primary' : ''}`}
                data-testid="settings-toggle-pet-btn"
                onClick={onTogglePet}
              >
                <Bot size={14} /> {petVisible ? t('settings.hidePet') : t('settings.showPet')}
              </button>
            )}
            <button
              type="button"
              className="pill-btn"
              data-testid="settings-restart-app-btn"
              onClick={() => void restartDesktopApp(client)}
            >
              <RotateCw size={14} /> {t('settings.restartApp')}
            </button>
          </div>
        </div>
          </div>
        </div>
      </div>

      {restartPromptLocale && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('settings.languageSavedRestartTitle')}
          data-testid="language-restart-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRestartPromptLocale(null);
          }}
        >
          <div className="modal-dialog" style={{ maxWidth: 440, display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <RotateCw size={16} color="var(--accent-blue)" />
              <strong style={{ fontSize: 15 }}>{t('settings.languageSavedRestartTitle')}</strong>
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--text-muted)' }}>
              {t('settings.languageSavedRestartBody')}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="pill-btn"
                data-testid="language-restart-later-btn"
                disabled={restartingApp}
                onClick={() => setRestartPromptLocale(null)}
              >
                {t('settings.restartLater')}
              </button>
              <button
                type="button"
                className="pill-btn primary"
                data-testid="language-restart-now-btn"
                disabled={restartingApp}
                onClick={async () => {
                  setRestartingApp(true);
                  try {
                    await restartDesktopApp(client);
                  } finally {
                    setRestartingApp(false);
                    setRestartPromptLocale(null);
                  }
                }}
              >
                <RotateCw size={13} className={restartingApp ? 'studio-spin' : ''} /> {t('settings.restartNow')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

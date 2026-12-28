import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Camera,
  CheckCircle2,
  Copy,
  Crosshair,
  Globe,
  Layers,
  Lock,
  PanelRight,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  mergeBrowserProfilesById,
  type BrowserCdpSession,
  type BrowserInspectSnapshot,
  type BrowserProfileRecord,
  type BrowserSnapshotRef,
  type BrowserTabInfo,
  type PickedElementInfo,
  type RuntimeApiClient,
  type UiVerifyReport,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { useI18n } from '../lib/i18n';

export interface PendingBrowserHandover {
  run_id?: string | null;
  reason?: string;
  url?: string;
  challenge?: string;
  message?: string;
}

export interface BrowserDockBarProps {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  activeBotId?: string | null;
  activeRunId?: string | null;
  selectedProfileId?: string;
  onSelectProfileId?: (profileId: string) => void;
  autoVerify?: boolean;
  onToggleAutoVerify?: (enabled: boolean) => void;
  pendingHandover?: PendingBrowserHandover | null;
  onHandoverResumed?: (resumedRunIds: string[]) => void;
  onElementPicked?: (element: PickedElementInfo, promptSnippet: string) => void;
  onSendPrompt?: (prompt: string) => void;
  onDispatchPrompt?: (prompt: string) => void;
  defaultUrl?: string | null;
  compact?: boolean;
}

export const BrowserDockBar: React.FC<BrowserDockBarProps> = ({
  client,
  workspaceRoot,
  activeBotId = null,
  activeRunId = null,
  selectedProfileId,
  onSelectProfileId,
  autoVerify: controlledAutoVerify,
  onToggleAutoVerify,
  pendingHandover = null,
  onHandoverResumed,
  onElementPicked,
  onSendPrompt,
  onDispatchPrompt,
  defaultUrl = '',
  compact = false,
}) => {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<BrowserProfileRecord[]>([]);
  const [internalProfileId, setInternalProfileId] = useState<string>('');
  const userPickedProfileRef = useRef(false);
  const activeProfileId = selectedProfileId || internalProfileId;
  const [accountPickerProfiles, setAccountPickerProfiles] = useState<BrowserProfileRecord[]>([]);
  const [pendingAllowProfile, setPendingAllowProfile] = useState<BrowserProfileRecord | null>(null);
  const [sessionAllowedIds, setSessionAllowedIds] = useState<Record<string, boolean>>({});
  const [smartConnectNotice, setSmartConnectNotice] = useState('');
  const [clonedChromeNotice, setClonedChromeNotice] = useState<{
    note: string;
    cdpUrl: string;
    hint: string;
  } | null>(null);
  const [copiedCdpUrl, setCopiedCdpUrl] = useState(false);

  const [internalAutoVerify, setInternalAutoVerify] = useState(true);
  const autoVerify =
    controlledAutoVerify !== undefined ? controlledAutoVerify : internalAutoVerify;

  const [urlInput, setUrlInput] = useState<string>(defaultUrl || 'http://127.0.0.1:5173');
  const userEditedUrlRef = useRef(false);
  const [sideBySide, setSideBySide] = useState<boolean>(true);
  const [session, setSession] = useState<BrowserCdpSession | null>(null);
  const [openTabs, setOpenTabs] = useState<BrowserTabInfo[]>([]);
  const [tabsBusy, setTabsBusy] = useState(false);
  const [snapshotRefs, setSnapshotRefs] = useState<BrowserSnapshotRef[]>([]);
  const [snapshotMeta, setSnapshotMeta] = useState<{ url?: string; title?: string } | null>(null);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [inspect, setInspect] = useState<BrowserInspectSnapshot | null>(null);
  const [inspectOpen, setInspectOpen] = useState(false);

  const [showAddProfile, setShowAddProfile] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileKind, setNewProfileKind] = useState<'work' | 'personal' | 'custom'>('custom');

  const [pickerActive, setPickerActive] = useState(false);
  const pickerStartedAtRef = useRef<number>(0);
  const [pickedElement, setPickedElement] = useState<PickedElementInfo | null>(null);
  const [verifyReport, setVerifyReport] = useState<UiVerifyReport | null>(null);

  const [handoverNote, setHandoverNote] = useState('');
  const [handoverBusy, setHandoverBusy] = useState(false);

  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [needsHttpConfirm, setNeedsHttpConfirm] = useState<'open' | 'verify' | null>(null);

  const pickerTimerRef = useRef<number | null>(null);
  const profileOptions = useMemo(
    () =>
      profiles.length > 0
        ? profiles.map((p) => ({
            value: p.id,
            label: `${p.name}${p.browser_family ? ` (${p.browser_family})` : ''}${p.account_email ? ` · ${p.account_email}` : ''}${p.kind === 'user_chrome_clone' ? ' [Clone]' : ''}`,
          }))
        : [{ value: '', label: t('browser.pickGoogleAccount') }],
    [profiles, t],
  );

  useEffect(() => {
    if (defaultUrl && !session && !userEditedUrlRef.current) {
      setUrlInput(defaultUrl);
    }
  }, [defaultUrl, session]);

  const selectProfile = (id: string) => {
    userPickedProfileRef.current = Boolean(id);
    setInternalProfileId(id);
    onSelectProfileId?.(id);
  };

  const toggleAutoVerify = () => {
    const next = !autoVerify;
    setInternalAutoVerify(next);
    onToggleAutoVerify?.(next);
  };

  const refreshProfiles = useCallback(async () => {
    try {
      const res = await client.listBrowserProfiles();
      const next = Array.isArray(res.profiles) ? res.profiles : [];
      setProfiles(next);
      const curId = selectedProfileId || internalProfileId;
      if (next.length > 0 && (!curId || !next.some((p) => p.id === curId))) {
        const preferred =
          next.find((p) => p.account_email) ||
          next.find((p) => p.is_detected) ||
          next[0];
        if (preferred) {
          setInternalProfileId(preferred.id);
          onSelectProfileId?.(preferred.id);
        }
      }
    } catch {
      // Ignore profile fetch errors while offline or booting
    }
  }, [client, selectedProfileId, internalProfileId, onSelectProfileId]);

  const refreshTabs = useCallback(async () => {
    if (typeof (client as any).listBrowserTabs !== 'function') return;
    try {
      const res = await client.listBrowserTabs();
      if (Array.isArray(res?.tabs)) {
        setOpenTabs(res.tabs);
      }
    } catch {
      // Optional tabs endpoint when browser is disconnected
    }
  }, [client]);

  const refreshInspect = useCallback(async () => {
    try {
      const res = await client.inspectBrowserSession();
      if (res?.inspect) {
        setInspect(res.inspect);
        const recentlyStarted = Date.now() - pickerStartedAtRef.current < 3500;
        if (res.inspect.picker_active || !recentlyStarted) {
          setPickerActive(Boolean(res.inspect.picker_active));
        }
        if (!res.inspect.active) {
          setSession(null);
          setOpenTabs([]);
        } else {
          if (res.inspect.profile_id && !userPickedProfileRef.current && !selectedProfileId && !internalProfileId) {
            setInternalProfileId(res.inspect.profile_id);
            onSelectProfileId?.(res.inspect.profile_id);
          }
          const liveInspectUrl = res.inspect.active_url || res.inspect.url;
          if (liveInspectUrl && !userEditedUrlRef.current) {
            setUrlInput(liveInspectUrl);
          }
          void refreshTabs();
        }
      }
    } catch {
      // Non-fatal inspect poll miss
    }
  }, [client, selectedProfileId, internalProfileId, onSelectProfileId, refreshTabs]);

  useEffect(() => {
    void refreshProfiles();
    void refreshInspect();
  }, [refreshProfiles, refreshInspect, activeRunId]);

  useEffect(() => {
    if (!inspect?.active && !inspectOpen) return;
    const timer = window.setInterval(() => {
      void refreshInspect();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [inspect?.active, inspectOpen, refreshInspect]);

  useEffect(() => {
    if (!pickerActive) {
      if (pickerTimerRef.current) {
        window.clearInterval(pickerTimerRef.current);
        pickerTimerRef.current = null;
      }
      return;
    }
    const poll = async () => {
      try {
        const res = await client.getElementPickerResult(workspaceRoot);
        const picked = res?.picked;
        if (picked?.picked && picked.element) {
          setPickedElement(picked.element);
          setPickerActive(false);
        } else if (picked && !picked.active) {
          setPickerActive(false);
        }
      } catch {
        // Ignore transient polling failure
      }
    };
    void poll();
    pickerTimerRef.current = window.setInterval(poll, 900);
    return () => {
      if (pickerTimerRef.current) {
        window.clearInterval(pickerTimerRef.current);
        pickerTimerRef.current = null;
      }
    };
  }, [pickerActive, client, workspaceRoot]);

  const resolvedBotId = (activeBotId || '').trim() || 'direct_model';

  const handleOpenBrowser = async (confirmed = false) => {
    setBusy(true);
    setErrorMsg('');
    setNeedsHttpConfirm(null);
    try {
      const res = await client.openBrowserSession({
        profile_id: activeProfileId,
        bot_id: resolvedBotId,
        url: urlInput.trim() || undefined,
        side_by_side: sideBySide,
        confirmed,
      } as any);
      setSession(res.session);
      const nextUrl = res.session?.url || res.session?.current_url;
      if (nextUrl) {
        setUrlInput(nextUrl);
      }
      if (Array.isArray(res.session?.tabs)) {
        setOpenTabs(res.session.tabs);
      } else {
        await refreshTabs();
      }
      await refreshInspect();
      await refreshProfiles();
    } catch (err: any) {
      const msg = err?.message || 'Failed to open visible browser';
      if (err?.requires_confirmation || /confirmed:\s*true|requires explicit confirmation/i.test(msg)) {
        setNeedsHttpConfirm('open');
      }
      setErrorMsg(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleCloseBrowser = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      await client.closeBrowserSession();
      setSession(null);
      setOpenTabs([]);
      setSnapshotRefs([]);
      setSnapshotMeta(null);
      setPickerActive(false);
      await refreshInspect();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to close browser session');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newProfileName.trim();
    if (!clean) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await client.createBrowserProfile({
        name: clean,
        browser_kind: newProfileKind,
      });
      setNewProfileName('');
      setShowAddProfile(false);
      await refreshProfiles();
      if (res.profile?.id) {
        selectProfile(res.profile.id);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create browser profile');
    } finally {
      setBusy(false);
    }
  };

  const handleSmartConnect = async (overrideProfileId?: string, grantSessionAllow = false) => {
    setBusy(true);
    setErrorMsg('');
    setSmartConnectNotice('');
    setClonedChromeNotice(null);
    try {
      const targetProf = overrideProfileId !== undefined ? overrideProfileId : activeProfileId || undefined;
      const res = await client.smartConnectBrowser({
        profile_id: targetProf || undefined,
        bot_id: resolvedBotId,
        url: urlInput.trim() || undefined,
        side_by_side: sideBySide,
        grant_session_allow: grantSessionAllow,
      });
      if (Array.isArray(res.profiles) && res.profiles.length > 0) {
        setProfiles((prev) => mergeBrowserProfilesById(prev, res.profiles!));
      }
      if (res.needs_profile_selection) {
        setPendingAllowProfile(null);
        setAccountPickerProfiles(res.profiles || []);
        setSmartConnectNotice(res.message || t('browser.pickGoogleAccount'));
        return;
      }
      if (res.needs_session_permission && res.profile) {
        setAccountPickerProfiles([]);
        setPendingAllowProfile(res.profile);
        setSmartConnectNotice(res.message || t('browser.allowSessionOnce'));
        return;
      }
      if (res.connected) {
        setAccountPickerProfiles([]);
        setPendingAllowProfile(null);
        if (res.mode === 'cloned_chrome_profile' && res.cookie_encryption_note) {
          setClonedChromeNotice({
            note: res.cookie_encryption_note,
            cdpUrl: res.real_chrome_cdp_url || 'chrome://inspect/#remote-debugging',
            hint:
              res.real_chrome_hint ||
              'Open chrome://inspect/#remote-debugging in your real Chrome browser, enable Remote Debugging, then click Attach Real Chrome.',
          });
        } else {
          setClonedChromeNotice(null);
        }
        const usedPid = res.profile?.id || res.session?.profile_id;
        await refreshProfiles();
        if (usedPid) {
          selectProfile(usedPid);
          setSessionAllowedIds((prev) => ({ ...prev, [usedPid]: true }));
        }
        setSession(res.session || null);
        const nextUrl = res.session?.url || res.session?.current_url;
        if (nextUrl) setUrlInput(nextUrl);
        if (res.inspect) setInspect(res.inspect);
        await refreshTabs();
        await refreshInspect();
      } else if (res.message) {
        setSmartConnectNotice(res.message);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to connect Chrome Remote Debugging');
    } finally {
      setBusy(false);
    }
  };

  const handleAllowSessionOnce = async (profile: BrowserProfileRecord) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await client.allowBrowserSession({
        profile_id: profile.id,
        bot_id: resolvedBotId,
        persist: false,
      });
      setSessionAllowedIds((prev) => ({ ...prev, [profile.id]: true }));
      setPendingAllowProfile(null);
      await handleSmartConnect(profile.id, true);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to allow Chrome profile for session');
      setBusy(false);
    }
  };

  const handleAlwaysAllowSession = async (profile: BrowserProfileRecord) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await client.allowBrowserSession({
        profile_id: profile.id,
        bot_id: resolvedBotId,
        persist: true,
      });
      setSessionAllowedIds((prev) => ({ ...prev, [profile.id]: true }));
      setPendingAllowProfile(null);
      await handleSmartConnect(profile.id, true);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save permanent Chrome profile permission');
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await client.deleteBrowserProfile(id);
      if (activeProfileId === id) {
        const remaining = profiles.find((p) => p.id !== id);
        selectProfile(remaining?.id || '');
      }
      await refreshProfiles();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to delete browser profile');
    } finally {
      setBusy(false);
    }
  };

  const handleDiscoverChrome = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await client.discoverBrowserProfiles();
      if (Array.isArray(res.profiles) && res.profiles.length > 0) {
        setProfiles((prev) => mergeBrowserProfilesById(prev, res.profiles));
      } else {
        await refreshProfiles();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to scan local browser profiles');
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchTab = async (tab: BrowserTabInfo) => {
    setTabsBusy(true);
    setErrorMsg('');
    try {
      const res = await client.switchBrowserTab(tab.id);
      if (res?.active_tab?.url || tab.url) {
        setUrlInput(res?.active_tab?.url || tab.url || urlInput);
      }
      await refreshTabs();
      await refreshInspect();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to switch browser tab');
    } finally {
      setTabsBusy(false);
    }
  };

  const handleNewTab = async () => {
    setTabsBusy(true);
    setErrorMsg('');
    try {
      await client.newBrowserTab(urlInput.trim() || undefined);
      await refreshTabs();
      await refreshInspect();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to open new tab');
    } finally {
      setTabsBusy(false);
    }
  };

  const handleCloseTab = async (targetId: string) => {
    setTabsBusy(true);
    setErrorMsg('');
    try {
      await client.closeBrowserTab(targetId);
      await refreshTabs();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to close browser tab');
    } finally {
      setTabsBusy(false);
    }
  };

  const handleSnapshotRefs = async () => {
    setSnapshotBusy(true);
    setErrorMsg('');
    try {
      const res = await client.browserSnapshotRefs({
        profile_id: activeProfileId,
        url: urlInput.trim() || undefined,
      });
      setSnapshotRefs(Array.isArray(res?.refs) ? res.refs : []);
      setSnapshotMeta({ url: res?.url, title: res?.title });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to capture snapshot refs');
    } finally {
      setSnapshotBusy(false);
    }
  };

  const handleCloneSafeCopy = async (profileId: string) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await client.cloneBrowserProfile(profileId);
      await refreshProfiles();
      if (res.profile?.id) {
        selectProfile(res.profile.id);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to clone Chrome profile');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePicker = async () => {
    setErrorMsg('');
    try {
      if (pickerActive) {
        pickerStartedAtRef.current = 0;
        await client.stopElementPicker();
        setPickerActive(false);
      } else {
        setPickedElement(null);
        pickerStartedAtRef.current = Date.now();
        await client.startElementPicker({
          url: urlInput.trim() || undefined,
        });
        setPickerActive(true);
      }
    } catch (err: any) {
      pickerStartedAtRef.current = 0;
      setPickerActive(false);
      setErrorMsg(err?.message || 'Open a visible browser session before picking an element');
    }
  };

  const handleClearInspect = async () => {
    try {
      await client.clearBrowserInspect();
      setVerifyReport(null);
      await refreshInspect();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to clear inspect buffers');
    }
  };

  const handleVerifyUi = async (confirmed = false) => {
    setVerifying(true);
    setErrorMsg('');
    setNeedsHttpConfirm(null);
    try {
      const res = await client.verifyBrowserUi({
        url: urlInput.trim() || inspect?.url || undefined,
        profile_id: activeProfileId,
        workspace_root: workspaceRoot || undefined,
        confirmed,
      });
      setVerifyReport(res.verify);
      setInspectOpen(true);
      await refreshInspect();
    } catch (err: any) {
      const msg = err?.message || 'UI verification failed';
      if (err?.requires_confirmation || /confirmed:\s*true|requires explicit confirmation/i.test(msg)) {
        setNeedsHttpConfirm('verify');
      }
      setErrorMsg(msg);
    } finally {
      setVerifying(false);
    }
  };

  const effectiveHandover: PendingBrowserHandover | null = useMemo(() => {
    if (pendingHandover) return pendingHandover;
    if (inspect?.handover_required) {
      return {
        run_id: activeRunId,
        reason: inspect.handover_challenge?.reason || 'manual',
        url: inspect.handover_challenge?.url || inspect.url,
        message:
          inspect.handover_challenge?.message ||
          'Human verification required in browser window. Complete it and click Resume Bot.',
      };
    }
    return null;
  }, [pendingHandover, inspect, activeRunId]);

  const handleResumeHandover = async () => {
    setHandoverBusy(true);
    setErrorMsg('');
    try {
      const res = await client.resumeBrowserHandover({
        run_id: effectiveHandover?.run_id || activeRunId || undefined,
        notes: handoverNote.trim() || undefined,
      });
      setHandoverNote('');
      await refreshInspect();
      onHandoverResumed?.(res.resumed_run_ids || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to resume bot after handover');
    } finally {
      setHandoverBusy(false);
    }
  };

  const consoleErrors = inspect?.console_errors || [];
  const networkFailures = inspect?.network_failures || [];
  const totalErrors = consoleErrors.length + networkFailures.length;
  const sessionActive = Boolean(inspect?.active || session);

  const formatPickedElementPrompt = (el: PickedElementInfo): string => {
    const hintLines = (el.matched_source_hints || [])
      .slice(0, 4)
      .map((h) => `- \`${h.file}:${h.line}\` (${h.query})`)
      .join('\n');
    return [
      `Target picked browser element \`${el.selector}\` (<${el.tag}>${el.text ? ` "${el.text.slice(0, 80)}"` : ''}):`,
      hintLines ? `Matched source hints:\n${hintLines}` : '',
      'Requested change: ',
    ]
      .filter(Boolean)
      .join('\n');
  };

  const formatBrowserErrorsPrompt = (): string => {
    const pageUrl = inspect?.url || urlInput || 'current browser page';
    const ceText = consoleErrors
      .slice(0, 8)
      .map((c) => `- [${c.level || 'error'}] ${c.text}`)
      .join('\n');
    const nfText = networkFailures
      .slice(0, 8)
      .map((n) => `- ${n.method} ${n.url} (${n.status ?? n.reason ?? 'failed'})`)
      .join('\n');
    return [
      `@browser Fix these live browser runtime errors on ${pageUrl}:`,
      ceText ? `Console Errors:\n${ceText}` : '',
      nfText ? `Network Failures:\n${nfText}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  };

  return (
    <div
      data-testid="browser-dock-bar"
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: 8,
        minWidth: 0,
        maxWidth: '100%',
        width: '100%',
        boxSizing: 'border-box',
        padding: compact ? '6px 10px' : '8px 12px',
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 12,
      }}
    >
      {/* Main Control Strip */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
          minWidth: 0,
          maxWidth: '100%',
        }}
      >
        <button
          type="button"
          className="pill-btn primary"
          style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
          data-testid="browser-smart-connect-btn"
          disabled={busy}
          onClick={() => void handleSmartConnect(userPickedProfileRef.current ? activeProfileId || '' : '', false)}
          title="Attach to running Chrome or choose a Google account Chrome profile"
        >
          <Globe size={12} /> {t('browser.connectChrome')}
        </button>

        {/* Profile Switcher (<StudioSelect> + Constrained Scrollable Quick Strip) */}
        <div style={{ minWidth: 185, maxWidth: 260, flex: '0 1 220px' }}>
          <StudioSelect
            compact
            testId="browser-profile-select"
            ariaLabel={t('browser.selectProfile')}
            value={activeProfileId}
            onChange={selectProfile}
            options={profileOptions}
          />
        </div>

        <button
          type="button"
          className="pill-btn"
          style={{ minHeight: 27, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-detect-chrome-btn"
          disabled={busy}
          onClick={() => void handleDiscoverChrome()}
          title="Scan local Chrome, Edge, and Brave user profiles"
        >
          <Search size={12} /> {t('browser.detectProfiles')}
        </button>

        <button
          type="button"
          className={`pill-btn ${showAddProfile ? 'primary' : ''}`}
          style={{ minHeight: 27, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-add-profile-btn"
          onClick={() => setShowAddProfile((v) => !v)}
        >
          <Plus size={12} /> Profile
        </button>

        <input
          type="text"
          className="studio-input compact"
          style={{ flex: '1 1 180px', minWidth: 150 }}
          data-testid="browser-url-input"
          aria-label="Browser target URL"
          value={urlInput}
          onChange={(e) => {
            userEditedUrlRef.current = true;
            setUrlInput(e.target.value);
          }}
          placeholder={t('browser.urlPlaceholder')}
        />

        {!sessionActive ? (
          <button
            type="button"
            className="pill-btn primary"
            style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
            data-testid="browser-open-btn"
            disabled={busy}
            onClick={() => void handleOpenBrowser(false)}
          >
            <Globe size={12} /> {busy ? t('common.loading') : t('browser.openSession')}
          </button>
        ) : (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="pill-btn primary"
              style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              data-testid="browser-open-btn"
              disabled={busy}
              onClick={() => void handleOpenBrowser(false)}
              title="Navigate / focus visible browser"
            >
              <Globe size={12} /> Go
            </button>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 28, padding: '0 9px', fontSize: 12 }}
              data-testid="browser-close-btn"
              disabled={busy}
              onClick={() => void handleCloseBrowser()}
            >
              <Square size={11} /> {t('browser.closeSession')}
            </button>
          </div>
        )}

        <button
          type="button"
          aria-pressed={sideBySide}
          className={`pill-btn ${sideBySide ? 'primary' : ''}`}
          style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-side-by-side-toggle"
          onClick={() => setSideBySide((v) => !v)}
          title="Tile visible browser window side-by-side"
        >
          <PanelRight size={12} /> {t('browser.sideBySide')}
        </button>

        <button
          type="button"
          aria-pressed={pickerActive}
          className={`pill-btn ${pickerActive ? 'primary' : ''}`}
          style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-pick-element-btn"
          onClick={() => void handleTogglePicker()}
        >
          <Crosshair size={12} /> {pickerActive ? t('browser.stopPicker') : t('browser.elementPicker')}
        </button>

        <button
          type="button"
          className="pill-btn"
          style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-snapshot-refs-btn"
          disabled={snapshotBusy}
          onClick={() => void handleSnapshotRefs()}
          title="Capture interactive DOM element refs"
        >
          <Camera size={12} /> {snapshotBusy ? t('common.loading') : t('browser.snapshotRefs')}
        </button>

        <button
          type="button"
          aria-expanded={inspectOpen}
          className={`pill-btn ${inspectOpen ? 'primary' : ''}`}
          style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-inspect-btn"
          onClick={() => {
            setInspectOpen((v) => !v);
            void refreshInspect();
          }}
        >
          <Activity size={12} />
          <span>{t('browser.inspect')}</span>
          <span
            data-testid="browser-inspect-error-badge"
            className={`badge num-tabular ${totalErrors > 0 ? 'danger' : 'ok'}`}
            style={{ padding: '0 6px', fontSize: 10.5 }}
          >
            {totalErrors}
          </span>
        </button>

        {!inspectOpen && totalErrors > 0 && onSendPrompt && (
          <button
            type="button"
            className="pill-btn primary"
            style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
            data-testid="browser-inspect-fix-btn"
            onClick={() => onSendPrompt(formatBrowserErrorsPrompt())}
          >
            <Send size={12} /> Fix Error with Bot
          </button>
        )}

        <button
          type="button"
          aria-pressed={autoVerify}
          className={`pill-btn ${autoVerify ? 'primary' : ''}`}
          style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
          data-testid="browser-auto-verify-toggle"
          onClick={toggleAutoVerify}
          title="Automatically verify responsive layout, broken images, and console errors after edits"
        >
          <ShieldCheck size={12} /> Auto-Verify
        </button>
      </div>

      {/* Scrollable Quick Profile Strip on its own bounded row */}
      <div
        className="tab-bar browser-profile-strip"
        role="tablist"
        aria-label="Browser Profiles"
        data-testid="browser-profile-switcher"
        style={profiles.length === 0 ? { display: 'none' } : undefined}
      >
          {profiles.map((p) => {
            const isSelected = p.id === activeProfileId;
            return (
              <div
                key={p.id}
                role="presentation"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-testid={`browser-profile-${p.id}`}
                  className={`tab-btn ${isSelected ? 'active' : ''}`}
                  onClick={() => selectProfile(p.id)}
                  title={p.account_email ? `${p.user_data_dir} (${p.account_email})` : p.user_data_dir || p.name}
                >
                  <span>{p.name}</span>
                  {p.account_email && (
                    <span className="badge blue" style={{ marginLeft: 4, fontSize: 9.5, padding: '0 4px' }}>
                      {p.account_email}
                    </span>
                  )}
                  {p.browser_family && (
                    <span className="badge" style={{ marginLeft: 4, fontSize: 9.5, padding: '0 4px' }}>
                      {p.browser_family}
                    </span>
                  )}
                  {sessionAllowedIds[p.id] && (
                    <span className="badge ok" style={{ marginLeft: 4, fontSize: 9.5, padding: '0 4px' }}>
                      {t('browser.sessionAllowed')}
                    </span>
                  )}
                  {p.kind === 'user_chrome_clone' && (
                    <span className="badge ok" style={{ marginLeft: 4, fontSize: 9.5, padding: '0 4px' }}>
                      Clone
                    </span>
                  )}
                </button>
                {p.is_detected && (
                  <button
                    type="button"
                    aria-label={`Clone safe copy of ${p.name}`}
                    data-testid={`browser-clone-profile-${p.id}`}
                    title="Clone into a safe automation copy (avoids Chrome 136 default dir lock)"
                    onClick={() => void handleCloneSafeCopy(p.id)}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--accent-blue)',
                      cursor: 'pointer',
                      padding: '2px 4px',
                      display: 'inline-flex',
                    }}
                  >
                    <Copy size={11} />
                  </button>
                )}
                {!p.is_detected && (
                  <button
                    type="button"
                    aria-label={`Delete profile ${p.name}`}
                    data-testid={`browser-delete-profile-${p.id}`}
                    onClick={() => void handleDeleteProfile(p.id)}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--text-subtle)',
                      cursor: 'pointer',
                      padding: '2px 4px',
                      display: 'inline-flex',
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      {/* Session Attach / Managed Status & Live Open Tabs Switcher */}
      <div
        data-testid="browser-session-status-banner"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          padding: '4px 8px',
          borderRadius: 8,
          background: 'rgba(255, 255, 255, 0.025)',
          border: '1px solid var(--border)',
          fontSize: 11.5,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className={`badge ${sessionActive ? 'ok' : ''}`}>
            {sessionActive
              ? session?.mode === 'attach' || session?.cdp_ws_url
                ? t('browser.attachStatus')
                : t('browser.managedStatus')
              : t('browser.disconnected')}
          </span>
          {(session?.cdp_port || session?.port || inspect?.port) && (
            <span className="badge num-tabular">
              CDP:{session?.cdp_port || session?.port || inspect?.port}
            </span>
          )}
          {(session?.current_url || session?.url || inspect?.url) && (
            <span
              className="privacy-sensitive"
              style={{ color: 'var(--text-muted)', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >
              {session?.current_url || session?.url || inspect?.url}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 22, padding: '0 7px', fontSize: 11 }}
            data-testid="browser-refresh-tabs-btn"
            disabled={tabsBusy}
            onClick={() => void refreshTabs()}
          >
            <RefreshCw size={10} /> {t('browser.openTabs')}
          </button>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 22, padding: '0 7px', fontSize: 11 }}
            data-testid="browser-new-tab-btn"
            disabled={tabsBusy}
            onClick={() => void handleNewTab()}
          >
            <Plus size={10} /> {t('browser.newTab')}
          </button>
        </div>
      </div>

      {openTabs.length > 0 && (
        <div className="browser-tabs-strip" data-testid="browser-open-tabs-strip">
          <span style={{ fontSize: 11, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Layers size={11} /> {t('browser.openTabs')}:
          </span>
          {openTabs.map((tab) => (
            <div key={tab.id} className={`browser-tab-pill ${tab.active ? 'active' : ''}`}>
              <button
                type="button"
                data-testid={`browser-tab-switch-${tab.id}`}
                onClick={() => void handleSwitchTab(tab)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  padding: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontSize: 11.5,
                }}
                title={tab.url || tab.title || tab.id}
              >
                {tab.title || tab.url || tab.id}
              </button>
              <button
                type="button"
                aria-label={`${t('browser.closeTab')}: ${tab.title || tab.id}`}
                data-testid={`browser-tab-close-${tab.id}`}
                onClick={() => void handleCloseTab(tab.id)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--text-subtle)',
                  cursor: 'pointer',
                  padding: 0,
                  display: 'inline-flex',
                }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      {snapshotRefs.length > 0 && (
        <div className="browser-snapshot-refs-bar" data-testid="browser-snapshot-refs-bar">
          <span style={{ fontSize: 11, color: 'var(--text-muted)', width: '100%' }}>
            {t('browser.snapshotRefs')} ({snapshotRefs.length})
            {snapshotMeta?.title ? ` — ${snapshotMeta.title}` : ''}:
          </span>
          {snapshotRefs.slice(0, 24).map((r) => (
            <button
              key={r.ref_id}
              type="button"
              className="badge"
              style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
              onClick={() =>
                onSendPrompt?.(
                  `Inspect element ref ${r.ref_id} (${r.role || r.tag || 'node'}${r.name ? `: "${r.name}"` : ''}) on ${snapshotMeta?.url || urlInput}`,
                )
              }
            >
              {r.ref_id}: {r.role || r.tag || 'el'}
              {r.name ? ` "${r.name.slice(0, 28)}"` : ''}
            </button>
          ))}
        </div>
      )}

      {/* Add Profile Inline Form */}
      {showAddProfile && (
        <form
          onSubmit={handleCreateProfile}
          data-testid="browser-add-profile-form"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            padding: '7px 9px',
            borderRadius: 9,
            background: 'var(--chrome)',
            border: '1px solid var(--border)',
          }}
        >
          <input
            className="studio-input compact"
            style={{ flex: '1 1 160px', minWidth: 130 }}
            data-testid="browser-new-profile-name"
            value={newProfileName}
            onChange={(e) => setNewProfileName(e.target.value)}
            placeholder="Profile name (e.g. QA Staging)"
          />
          <button
            type="submit"
            className="pill-btn primary"
            style={{ minHeight: 27, fontSize: 11.5 }}
            data-testid="browser-create-profile-submit"
            disabled={busy || !newProfileName.trim()}
          >
            Create Profile
          </button>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 27, padding: '0 8px' }}
            onClick={() => setShowAddProfile(false)}
          >
            <X size={12} />
          </button>
        </form>
      )}

      {/* Error / HTTP Confirmation Banner */}
      {errorMsg && (
        <div
          role="alert"
          data-testid="browser-dock-error"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            padding: '6px 10px',
            borderRadius: 8,
            background: 'var(--danger-soft)',
            border: '1px solid rgba(248, 113, 113, 0.35)',
            color: 'var(--text)',
            fontSize: 12,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={13} color="var(--danger)" />
            {errorMsg}
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            {needsHttpConfirm && (
              <button
                type="button"
                className="pill-btn primary"
                style={{ minHeight: 24, fontSize: 11 }}
                data-testid="browser-confirm-http-btn"
                onClick={() =>
                  void (needsHttpConfirm === 'verify'
                    ? handleVerifyUi(true)
                    : handleOpenBrowser(true))
                }
              >
                {needsHttpConfirm === 'verify'
                  ? 'Verify Remote HTTP Anyway'
                  : 'Open Remote HTTP Anyway'}
              </button>
            )}
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 24, padding: '0 6px' }}
              onClick={() => {
                setErrorMsg('');
                setNeedsHttpConfirm(null);
              }}
            >
              <X size={11} />
            </button>
          </div>
        </div>
      )}

      {/* Live Handover Resume Card */}
      {effectiveHandover && (
        <div
          data-testid="browser-handover-card"
          role="region"
          aria-label="Browser Handover Required"
          style={{
            display: 'grid',
            gap: 8,
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--warn-soft)',
            border: '1px solid rgba(251, 191, 36, 0.45)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Lock size={14} color="var(--warn)" />
              <strong style={{ fontSize: 12.5 }}>Human Verification Handover</strong>
              <span className="badge warn" style={{ textTransform: 'uppercase' }}>
                {effectiveHandover.reason || 'manual'}
              </span>
            </div>
            {effectiveHandover.url && (
              <span
                style={{
                  fontSize: 11,
                  color: 'var(--text-muted)',
                  fontFamily: 'var(--font-mono)',
                  maxWidth: 320,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {effectiveHandover.url}
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text)' }}>
            {effectiveHandover.message ||
              effectiveHandover.challenge ||
              'Complete the login, 2FA, or CAPTCHA challenge in the visible browser window, then click Resume Bot.'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <input
              type="text"
              className="studio-input compact"
              style={{ flex: '1 1 200px' }}
              data-testid="browser-handover-note-input"
              value={handoverNote}
              onChange={(e) => setHandoverNote(e.target.value)}
              placeholder="Optional note for bot (e.g. Signed in to staging account)"
            />
            <button
              type="button"
              className="pill-btn primary"
              style={{ minHeight: 28, fontSize: 12 }}
              data-testid="browser-handover-resume-btn"
              disabled={handoverBusy}
              onClick={() => void handleResumeHandover()}
            >
              <Play size={12} /> {handoverBusy ? 'Resuming...' : 'Resume Bot'}
            </button>
          </div>
        </div>
      )}

      {/* Picked Element Result Card */}
      {pickedElement && (
        <div
          data-testid="browser-picked-element-card"
          style={{
            display: 'grid',
            gap: 6,
            padding: '8px 10px',
            borderRadius: 10,
            background: 'var(--chrome)',
            border: '1px solid var(--border-strong)',
            fontSize: 12,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <Crosshair size={13} color="var(--accent-blue)" />
              <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--accent-blue)' }}>
                {pickedElement.selector}
              </code>
              <span className="badge">&lt;{pickedElement.tag}&gt;</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="pill-btn primary"
                style={{ minHeight: 25, fontSize: 11.5 }}
                data-testid="browser-send-picked-btn"
                onClick={() => {
                  const snippet = formatPickedElementPrompt(pickedElement);
                  if (onElementPicked) {
                    onElementPicked(pickedElement, snippet);
                  } else {
                    onSendPrompt?.(snippet);
                  }
                }}
              >
                <Send size={11} /> Send to Bot
              </button>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 25, padding: '0 6px' }}
                onClick={() => setPickedElement(null)}
              >
                <X size={11} />
              </button>
            </div>
          </div>
          {pickedElement.text && (
            <div style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
              Text: “{pickedElement.text.slice(0, 120)}”
            </div>
          )}
          {pickedElement.matched_source_hints?.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {pickedElement.matched_source_hints.slice(0, 5).map((h, i) => (
                <span key={i} className="badge blue" style={{ fontFamily: 'var(--font-mono)' }}>
                  {h.file}:{h.line}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Smart Chrome Google Account Picker & 1-Time Session Allow Prompt */}
      {accountPickerProfiles.length > 0 && (
        <div
          className="browser-account-picker"
          data-testid="browser-account-picker"
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ fontSize: 12 }}>{t('browser.pickGoogleAccount')}</strong>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 6px' }}
              onClick={() => setAccountPickerProfiles([])}
            >
              <X size={11} />
            </button>
          </div>
          {smartConnectNotice && (
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{smartConnectNotice}</div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {accountPickerProfiles.map((prof) => (
              <button
                key={prof.id}
                type="button"
                className="pill-btn"
                data-testid={`browser-pick-account-${prof.id}`}
                onClick={() => void handleSmartConnect(prof.id, false)}
                style={{ justifyContent: 'flex-start', textAlign: 'left', gap: 6 }}
              >
                <span>{prof.name}</span>
                {prof.account_email && <span className="badge blue">{prof.account_email}</span>}
                {prof.browser_family && <span className="badge">{prof.browser_family}</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {pendingAllowProfile && (
        <div
          className="browser-account-picker"
          data-testid="browser-session-allow-prompt"
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 12 }}>
              <Lock size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              <strong>{pendingAllowProfile.name}</strong>
              {pendingAllowProfile.account_email && (
                <span style={{ color: 'var(--text-muted)', marginLeft: 6 }}>
                  ({pendingAllowProfile.account_email})
                </span>
              )}
              <span style={{ color: 'var(--text-muted)', marginLeft: 6 }}>
                — {smartConnectNotice || t('browser.allowSessionOnce')}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="pill-btn"
                data-testid="browser-allow-session-btn"
                disabled={busy}
                onClick={() => void handleAllowSessionOnce(pendingAllowProfile)}
              >
                <ShieldCheck size={12} /> {t('browser.allowSessionOnce')}
              </button>
              <button
                type="button"
                className="pill-btn primary"
                data-testid="browser-always-allow-session-btn"
                disabled={busy}
                onClick={() => void handleAlwaysAllowSession(pendingAllowProfile)}
              >
                <ShieldCheck size={12} /> {t('approval.alwaysAllow')}
              </button>
              <button
                type="button"
                className="pill-btn"
                onClick={() => setPendingAllowProfile(null)}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        </div>
      )}

      {clonedChromeNotice && (
        <div
          className="browser-account-picker"
          data-testid="browser-cloned-chrome-notice"
          style={{ gap: 6 }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ fontSize: 11.5, lineHeight: 1.45, color: 'var(--text)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                <AlertTriangle size={13} color="var(--warn)" />
                <strong>Studio Copy Isolated Session</strong>
              </div>
              <div style={{ color: 'var(--text-muted)' }}>{clonedChromeNotice.note}</div>
              <div style={{ marginTop: 4 }}>{clonedChromeNotice.hint}</div>
            </div>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 6px' }}
              title="Dismiss"
              onClick={() => setClonedChromeNotice(null)}
            >
              <X size={11} />
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pill-btn"
              data-testid="browser-copy-chrome-debug-url-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(clonedChromeNotice.cdpUrl);
                setCopiedCdpUrl(true);
                window.setTimeout(() => setCopiedCdpUrl(false), 1800);
              }}
            >
              {copiedCdpUrl ? <CheckCircle2 size={12} /> : <Copy size={12} />}{' '}
              {copiedCdpUrl ? 'Copied!' : `Copy ${clonedChromeNotice.cdpUrl}`}
            </button>
            <button
              type="button"
              className="pill-btn primary"
              data-testid="browser-attach-real-chrome-btn"
              disabled={busy}
              onClick={() => void handleSmartConnect('', false)}
            >
              <Globe size={12} /> Attach Real Chrome
            </button>
          </div>
        </div>
      )}

      {/* Inspect Console & Network Drawer */}
      {inspectOpen && (
        <div
          className="browser-console-errors-panel"
          data-testid="browser-inspect-drawer"
          style={{
            display: 'grid',
            gap: 8,
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--chrome)',
            border: '1px solid var(--border)',
            maxHeight: 260,
            overflowY: 'auto',
          }}
        >
          <div
            data-testid="browser-console-errors-panel"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 12 }}>{t('browser.consoleErrors')} &amp; Network</strong>
              {inspect?.active && (
                <span className="badge ok">
                  Port {inspect.port}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 24, fontSize: 11 }}
                data-testid="browser-verify-now-btn"
                disabled={verifying}
                onClick={() => void handleVerifyUi()}
              >
                <ShieldCheck size={11} /> {verifying ? 'Verifying...' : 'Run UI Verify'}
              </button>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 24, fontSize: 11 }}
                onClick={() => void refreshInspect()}
              >
                <RefreshCw size={11} /> Refresh
              </button>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 24, fontSize: 11 }}
                data-testid="browser-inspect-clear-btn"
                onClick={() => void handleClearInspect()}
              >
                Clear
              </button>
              {totalErrors > 0 && (onDispatchPrompt || onSendPrompt) && (
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ minHeight: 24, fontSize: 11 }}
                  data-testid="browser-inspect-fix-btn"
                  onClick={() => {
                    const prompt = formatBrowserErrorsPrompt();
                    if (onDispatchPrompt) onDispatchPrompt(prompt);
                    else onSendPrompt?.(prompt);
                  }}
                >
                  <Send size={11} /> Fix Error with Bot
                </button>
              )}
            </div>
          </div>

          {verifyReport && (
            <div
              data-testid="browser-verify-report"
              style={{
                padding: '6px 8px',
                borderRadius: 8,
                background: verifyReport.ok ? 'var(--ok-soft)' : 'var(--danger-soft)',
                fontSize: 11.5,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                flexWrap: 'wrap',
              }}
            >
              {verifyReport.ok ? (
                <CheckCircle2 size={13} color="var(--ok)" />
              ) : (
                <AlertTriangle size={13} color="var(--danger)" />
              )}
              <span>{verifyReport.summary}</span>
            </div>
          )}

          {totalErrors === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {t('browser.noConsoleErrors')}
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 5 }}>
              {consoleErrors.map((ce, i) => (
                <div
                  key={`ce-${i}`}
                  style={{
                    padding: '5px 8px',
                    borderRadius: 7,
                    background: 'var(--surface)',
                    border: '1px solid rgba(248, 113, 113, 0.28)',
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11.5,
                  }}
                >
                  <span className="badge danger" style={{ marginRight: 6 }}>
                    console.{ce.level}
                  </span>
                  <span>{ce.text || (ce as any).message}</span>
                  {ce.url && (
                    <span style={{ marginLeft: 8, color: 'var(--text-subtle)', fontSize: 10.5 }}>
                      ({ce.url})
                    </span>
                  )}
                </div>
              ))}
              {networkFailures.map((nf, i) => (
                <div
                  key={`nf-${i}`}
                  style={{
                    padding: '5px 8px',
                    borderRadius: 7,
                    background: 'var(--surface)',
                    border: '1px solid rgba(251, 191, 36, 0.28)',
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11.5,
                  }}
                >
                  <span className="badge warn" style={{ marginRight: 6 }}>
                    {nf.status ?? nf.reason}
                  </span>
                  <span>
                    {nf.method} {nf.url}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

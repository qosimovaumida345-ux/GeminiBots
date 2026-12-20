import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUp,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  LogOut,
  MessageSquarePlus,
  Mic,
  Monitor,
  MoreHorizontal,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  ThumbsDown,
  ThumbsUp,
  X,
} from 'lucide-react';
import {
  RuntimeApiClient,
  closeSkydiveWindow,
  detectRuntimeConnection,
  isTauriEnvironment,
  openExternalUrl,
  type BotComputerState,
  type ComputerPermissionsInfo,
  type PermissionProfile,
} from '../lib/runtime';
import { useI18n } from '../lib/i18n';
import {
  classifyMicError,
  startLiveVadCapture,
  stopActiveAudio,
  type LiveVadController,
  type MicErrorKind,
} from '../lib/voiceRecorder';
import { SkydiveEmblem } from './SkydiveEmblem';

export const SKYDIVE_PERMISSION_STORAGE_KEY = 'gemini_bots_permission_profile';
export const SKYDIVE_PERMISSIONS_ONBOARDED_KEY = 'gemini_bots_skydive_permissions_onboarded_v1';
export const SKYDIVE_AUTO_MODEL = 'skydive-auto' as const;
export const WINDOWS_MIC_SETTINGS_URI = 'ms-settings:privacy-microphone';

export const SKYDIVE_SPEED_OPTIONS = [
  { value: 'deliberate', labelKey: 'skydive.speedDeliberate', fallback: 'Deliberate' },
  { value: 'guided', labelKey: 'skydive.speedDefault', fallback: 'Default' },
  { value: 'instant', labelKey: 'skydive.speedFastest', fallback: 'Fastest' },
] as const;

export const SKYDIVE_PERMISSION_OPTIONS: Array<{ value: PermissionProfile; label: string }> = [
  { value: 'ask_every_time', label: 'Ask every time' },
  { value: 'auto_approve', label: 'Auto-approve' },
  { value: 'full_access', label: 'Full access' },
];

const WAVEFORM_MULTIPLIERS = [0.75, 1.0, 0.9, 0.68] as const;

export type SkydiveKeyAction =
  | 'send'
  | 'send_keep_expanded'
  | 'newline'
  | 'abort'
  | 'clear_draft'
  | 'close'
  | 'none';

export function resolveSkydiveKeyAction(
  event: { key: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean },
  isRunning: boolean,
  draftText: string,
): SkydiveKeyAction {
  if (event.key === 'Escape') {
    if (isRunning) return 'abort';
    if (draftText.trim().length > 0) return 'clear_draft';
    return 'close';
  }
  if (event.key === 'Enter') {
    if (event.shiftKey) return 'newline';
    if (event.ctrlKey || event.metaKey) return 'send_keep_expanded';
    return 'send';
  }
  return 'none';
}

function readPersistedPermission(): PermissionProfile {
  try {
    if (typeof localStorage === 'undefined') return 'ask_every_time';
    const raw = localStorage.getItem(SKYDIVE_PERMISSION_STORAGE_KEY);
    if (raw === 'auto_approve' || raw === 'full_access' || raw === 'ask_every_time') {
      return raw;
    }
  } catch {}
  return 'ask_every_time';
}

function writePersistedPermission(next: PermissionProfile): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SKYDIVE_PERMISSION_STORAGE_KEY, next);
    }
  } catch {}
}

function readPersistedPermissionsOnboarded(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(SKYDIVE_PERMISSIONS_ONBOARDED_KEY) === '1';
  } catch {}
  return false;
}

function writePersistedPermissionsOnboarded(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SKYDIVE_PERMISSIONS_ONBOARDED_KEY, '1');
    }
  } catch {}
}

function normalizeSkydiveSpeed(raw?: string | null): 'deliberate' | 'guided' | 'instant' {
  const s = (raw || 'guided').toLowerCase();
  if (s === 'deliberate') return 'deliberate';
  if (s === 'instant' || s === 'fastest') return 'instant';
  return 'guided';
}

export interface SkydiveAppWindowProps {
  client?: RuntimeApiClient | null;
  standaloneModal?: boolean;
  initialOptionsOpen?: boolean;
  initialFeedbackOpen?: boolean;
  initialPermissionsOpen?: boolean;
  initialExpanded?: boolean;
  initialCollapsedOrb?: boolean;
  initialDraft?: string;
  initialState?: BotComputerState | null;
  initialMicErrorKind?: MicErrorKind | null;
  initialMicStarting?: boolean;
  onClose?: () => void;
  onStateChange?: (st: BotComputerState) => void;
}

type PendingLaunch = { pending: { text: string; source: 'voice' | 'text' }[] };

export const SkydiveAppWindow: React.FC<SkydiveAppWindowProps> = ({
  client: clientProp = null,
  standaloneModal = false,
  initialOptionsOpen = false,
  initialFeedbackOpen = false,
  initialPermissionsOpen = false,
  initialExpanded = true,
  initialCollapsedOrb = false,
  initialDraft = '',
  initialState = null,
  initialMicErrorKind = null,
  initialMicStarting = false,
  onClose,
  onStateChange,
}) => {
  const { locale, t } = useI18n();
  const isPrewarmedTauriHost =
    !standaloneModal &&
    isTauriEnvironment() &&
    !initialState &&
    !initialOptionsOpen &&
    !initialFeedbackOpen &&
    !initialPermissionsOpen;

  const [windowVisible, setWindowVisible] = useState<boolean>(!isPrewarmedTauriHost);
  const [client, setClient] = useState<RuntimeApiClient | null>(clientProp);
  const [computerState, setComputerState] = useState<BotComputerState | null>(initialState);
  const [draft, setDraft] = useState(initialDraft);
  const [sending, setSending] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [runStatus, setRunStatus] = useState<'idle' | 'running' | 'error'>('idle');
  const [statusError, setStatusError] = useState<string | null>(null);
  const [actionFeed, setActionFeed] = useState<string[]>([]);

  const [cursorSpeed, setCursorSpeed] = useState<'deliberate' | 'guided' | 'instant'>(() =>
    normalizeSkydiveSpeed(initialState?.cursor_speed),
  );
  const [permissionProfile, setPermissionProfile] = useState<PermissionProfile>(() =>
    readPersistedPermission(),
  );

  const [collapsedOrb, setCollapsedOrb] = useState(initialCollapsedOrb);
  const [optionsOpen, setOptionsOpen] = useState(initialOptionsOpen);
  const [feedbackOpen, setFeedbackOpen] = useState(initialFeedbackOpen);
  const [permissionsOpen, setPermissionsOpen] = useState(initialPermissionsOpen);
  const [permissionsInfo, setPermissionsInfo] = useState<ComputerPermissionsInfo | null>(null);
  const screenReady = permissionsInfo?.screen_capture_ready === true;
  const [micPermissionState, setMicPermissionState] = useState<'unknown' | 'granted' | 'denied' | 'unavailable'>(
    initialMicErrorKind === 'permission_denied'
      ? 'denied'
      : initialMicErrorKind === 'no_device' || initialMicErrorKind === 'unavailable'
        ? 'unavailable'
        : 'unknown',
  );
  const [permissionsChecking, setPermissionsChecking] = useState(false);
  const [expanded, setExpanded] = useState(initialExpanded);
  const [showPip, setShowPip] = useState(Boolean(initialState?.screenshot_data_url));
  const [pipFrameUrl, setPipFrameUrl] = useState<string | null>(null);

  const [micActive, setMicActive] = useState(false);
  const [micStarting, setMicStarting] = useState(initialMicStarting);
  const [micLevel, setMicLevel] = useState(0);
  const [micErrorKind, setMicErrorKind] = useState<MicErrorKind | null>(initialMicErrorKind);
  const [micErrorMsg, setMicErrorMsg] = useState<string>('');

  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackRating, setFeedbackRating] = useState<'good' | 'improve' | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [feedbackCopied, setFeedbackCopied] = useState(false);
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);

  const sessionIdRef = useRef<string>(`sky_${Date.now().toString(36)}`);
  const conversationIdRef = useRef<string>(`conv_skydive_${Date.now().toString(36)}`);
  const activeRunIdRef = useRef<string | null>(null);
  // Esc may arrive before startRun returns its ID. Only this launch owns its queued instructions.
  const launchRef = useRef<PendingLaunch | null>(null);
  const voiceEpoch = useRef(0);
  const keepExpandedRef = useRef(false);
  const lastSeqRef = useRef<number | undefined>(
    typeof initialState?.frame_seq === 'number' ? initialState.frame_seq : undefined,
  );
  const inFlightPipRef = useRef(false);
  const vadRef = useRef<LiveVadController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const runUnsubRef = useRef<(() => void) | null>(null);
  const prevVisibleRef = useRef<boolean>(!isPrewarmedTauriHost);

  const isRunning = Boolean(
    sending ||
      activeRunId ||
      runStatus === 'running' ||
      (computerState?.active &&
        (computerState?.phase === 'planning' ||
          computerState?.phase === 'executing' ||
          computerState?.phase === 'verifying')),
  );
  const isSkydiveLive = Boolean(computerState?.skydive_live);

  useEffect(() => {
    activeRunIdRef.current = activeRunId;
  }, [activeRunId]);

  // Sync window visibility when hosted in the pre-warmed hidden Tauri "skydive" window.
  useEffect(() => {
    if (!isPrewarmedTauriHost) return;
    let disposed = false;
    let unlistenFn: (() => void) | null = null;

    (async () => {
      try {
        const [{ getCurrentWindow }, { listen }] = await Promise.all([
          import('@tauri-apps/api/window'),
          import('@tauri-apps/api/event'),
        ]);
        const win = getCurrentWindow();
        const initiallyVisible = await win.isVisible().catch(() => false);
        if (!disposed) setWindowVisible(Boolean(initiallyVisible));
        const unlisten = await listen<{ visible?: boolean }>('skydive-window-visibility', (ev) => {
          if (!disposed) setWindowVisible(Boolean(ev.payload?.visible));
        });
        if (disposed) {
          unlisten();
        } else {
          unlistenFn = unlisten;
        }
      } catch {
        if (!disposed) setWindowVisible(true);
      }
    })();

    return () => {
      disposed = true;
      unlistenFn?.();
    };
  }, [isPrewarmedTauriHost]);

  const checkScreenAndMicPermissions = useCallback(
    async (activeClient?: RuntimeApiClient | null) => {
      const targetClient = activeClient ?? client;
      setPermissionsChecking(true);
      try {
        if (targetClient) {
          try {
            const perms = await targetClient.getComputerPermissions();
            setPermissionsInfo(perms);
          } catch { setPermissionsInfo(null); }
        }
        if (typeof navigator === 'undefined') return;
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
          try {
            const status = await navigator.permissions.query({
              name: 'microphone' as PermissionName,
            });
            if (status.state === 'granted') {
              setMicPermissionState('granted');
              return;
            }
            if (status.state === 'denied') {
              setMicPermissionState('denied');
              return;
            }
          } catch {}
        }
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
          setMicPermissionState('unavailable');
        }
      } finally {
        setPermissionsChecking(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (clientProp) {
      setClient(clientProp);
      return;
    }
    let mounted = true;
    void detectRuntimeConnection()
      .then((conn) => {
        if (mounted) setClient(new RuntimeApiClient(conn));
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [clientProp]);

  const applyComputerState = useCallback(
    (incoming: Partial<BotComputerState>) => {
      setComputerState((prev) => {
        const merged = { ...(prev || ({} as BotComputerState)), ...incoming };
        if (typeof merged.frame_seq === 'number' && Number.isFinite(merged.frame_seq)) {
          lastSeqRef.current = merged.frame_seq;
        }
        if (merged.cursor_speed) {
          setCursorSpeed(normalizeSkydiveSpeed(merged.cursor_speed));
        }
        onStateChange?.(merged as BotComputerState);
        return merged as BotComputerState;
      });
    },
    [onStateChange],
  );

  // Start live feed / check onboarding ONLY when visible (prevents stray blue glow at app boot).
  const autoLiveAttemptedRef = useRef(false);
  useEffect(() => {
    const targetClient = clientProp || client;
    if (!windowVisible) {
      if (prevVisibleRef.current) {
        voiceEpoch.current++;
        if (vadRef.current) {
          void vadRef.current.stop();
          vadRef.current = null;
          setMicActive(false);
          setMicLevel(0);
        }
        stopActiveAudio();
        if (targetClient && !activeRunIdRef.current) {
          void targetClient.stopSkydiveLive().catch(() => {});
        }
        autoLiveAttemptedRef.current = false;
      }
      prevVisibleRef.current = false;
      return;
    }

    const justShown = !prevVisibleRef.current;
    prevVisibleRef.current = true;
    if (justShown) {
      setCollapsedOrb(false);
      if (readPersistedPermissionsOnboarded()) window.setTimeout(() => textareaRef.current?.focus(), 60);
    }

    if (!readPersistedPermissionsOnboarded()) {
      setPermissionsOpen(true);
      void checkScreenAndMicPermissions(targetClient);
      return;
    }
    if (targetClient && !autoLiveAttemptedRef.current && !initialState) {
      autoLiveAttemptedRef.current = true;
      void targetClient
        .startSkydiveLive()
        .then((res) => {
          if (res?.state) applyComputerState(res.state);
        })
        .catch(() => {});
    }
  }, [windowVisible, clientProp, client, initialState, checkScreenAndMicPermissions, applyComputerState]);

  // Subscribe to computer SSE stream only while visible (fallback poll only when disconnected)
  useEffect(() => {
    if (!client || !windowVisible) return;
    let cancelled = false;
    let sseHealthy = typeof EventSource !== 'undefined';
    let inFlightPoll = false;

    void client
      .getComputerState()
      .then((res) => {
        if (!cancelled && res?.state) applyComputerState(res.state);
      })
      .catch(() => {});

    const unsub = sseHealthy
      ? client.subscribeComputerStream(
          (st) => {
            if (!cancelled) {
              sseHealthy = true;
              applyComputerState(st);
            }
          },
          () => {
            sseHealthy = false;
          },
          () => {
            sseHealthy = true;
          },
        )
      : () => {};

    const pollTimer = window.setInterval(async () => {
      if (cancelled || sseHealthy || inFlightPoll || (typeof document !== 'undefined' && document.hidden)) {
        return;
      }
      inFlightPoll = true;
      try {
        const res = await client.getComputerOverlayState();
        if (!cancelled && res?.state) applyComputerState(res.state);
      } catch {
      } finally {
        inFlightPoll = false;
      }
    }, 1200);

    return () => {
      cancelled = true;
      unsub();
      window.clearInterval(pollTimer);
    };
  }, [client, windowVisible, applyComputerState]);

  // Deduplicated since_seq live PiP polling
  useEffect(() => {
    if (!client || !windowVisible || !isSkydiveLive || !showPip || !expanded || collapsedOrb) return;
    let alive = true;

    const pullFrame = async () => {
      if (
        !alive ||
        inFlightPipRef.current ||
        (typeof document !== 'undefined' && document.hidden)
      ) {
        return;
      }
      inFlightPipRef.current = true;
      try {
        const res = await client.getComputerLiveFrame(true, lastSeqRef.current);
        if (!alive) return;
        if (typeof res?.frame_seq === 'number' && Number.isFinite(res.frame_seq)) {
          lastSeqRef.current = res.frame_seq;
        }
        if (
          res?.changed !== false &&
          typeof res?.data_url === 'string' &&
          res.data_url.startsWith('data:image/')
        ) {
          setPipFrameUrl(res.data_url);
        }
      } catch {
      } finally {
        inFlightPipRef.current = false;
      }
    };

    void pullFrame();
    const timer = window.setInterval(() => void pullFrame(), 650);
    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden) void pullFrame();
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVis);
    }
    return () => {
      alive = false;
      inFlightPipRef.current = false;
      window.clearInterval(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVis);
      }
    };
  }, [client, windowVisible, isSkydiveLive, showPip, expanded, collapsedOrb]);

  // Cleanup run stream + mic on unmount
  useEffect(() => {
    return () => {
      launchRef.current = null;
      voiceEpoch.current++;
      runUnsubRef.current?.();
      stopActiveAudio();
      if (vadRef.current) {
        void vadRef.current.stop();
        vadRef.current = null;
      }
    };
  }, []);

  const pushActionEntry = useCallback((text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setActionFeed((prev) => [clean, ...prev.filter((item) => item !== clean)].slice(0, 12));
  }, []);

  const handleCloseWindow = useCallback(async () => {
    launchRef.current = null;
    voiceEpoch.current++;
    setSending(false);
    setRunStatus('idle');
    if (vadRef.current) {
      void vadRef.current.stop();
      vadRef.current = null;
      setMicActive(false);
    }
    setMicStarting(false);
    stopActiveAudio();
    if (client) {
      const rid = activeRunIdRef.current;
      if (rid) {
        await client.cancelRun(rid);
        runUnsubRef.current?.();
        runUnsubRef.current = null;
        activeRunIdRef.current = null;
        setActiveRunId(null);
        setRunStatus('idle');
      }
      await client.stopSkydiveLive().catch(() => {});
    }
    if (onClose) {
      onClose();
      return;
    }
    const closedTauri = await closeSkydiveWindow();
    if (!closedTauri && typeof window !== 'undefined' && window.opener) {
      window.close();
    }
  }, [client, onClose]);

  const handleAbort = useCallback(async () => {
    launchRef.current = null;
    voiceEpoch.current++;
    setSending(false);
    setRunStatus('idle');
    const rid = activeRunIdRef.current;
    if (client && rid) {
      try { await client.cancelRun(rid); }
      catch (error) { setStatusError(String(error)); return; }
    }
    activeRunIdRef.current = null;
    setActiveRunId(null);
    runUnsubRef.current?.();
    runUnsubRef.current = null;
    if (client) {
      await client.stopSkydiveLive().catch(() => {});
      const res = await client.getComputerState().catch(() => null);
      if (res?.state) applyComputerState(res.state);
    }
    pushActionEntry(t('skydive.canceled'));
  }, [client, applyComputerState, pushActionEntry, t]);

  useEffect(() => {
    if (!windowVisible || !isRunning) return;
    const onEscape = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented || ev.repeat || ev.isComposing) return;
      ev.preventDefault();
      void handleAbort();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [windowVisible, isRunning, handleAbort]);

  const handleQuitSkydive = useCallback(async () => {
    setOptionsOpen(false);
    await handleCloseWindow().catch((err) => setStatusError(String(err)));
  }, [client, applyComputerState, handleCloseWindow]);

  const handleSendText = useCallback(
    async (rawText?: string, keepExpandedAfter = false, source: 'voice' | 'text' = 'text') => {
      const cleaned = (rawText ?? draft).trim();
      if (!cleaned) return;
      if (!readPersistedPermissionsOnboarded()) {
        setPermissionsOpen(true);
        void checkScreenAndMicPermissions();
        return;
      }
      if (!client) {
        setStatusError(t('skydive.runtimeStarting'));
        return;
      }
      if (!rawText) setDraft('');
      setStatusError(null);
      keepExpandedRef.current = keepExpandedAfter;
      setExpanded(true);
      setCollapsedOrb(false);

      if (launchRef.current) {
        launchRef.current.pending.push({ text: cleaned, source });
        return;
      }

      // Always read activeRunIdRef.current so live voice/text steer never hits a stale closure
      const currentRunId = activeRunIdRef.current;
      const computerBusy = Boolean(
        currentRunId ||
          (computerState?.active &&
            (computerState?.phase === 'planning' ||
              computerState?.phase === 'executing' ||
              computerState?.phase === 'verifying')),
      );
      if (computerBusy) {
        try {
          const reflex = await client.sendComputerReflex(cleaned);
          if (reflex?.matched) {
            pushActionEntry(`${t('skydive.steer')} · ${cleaned} (${reflex.elapsed_ms ?? 0}ms)`);
            return;
          }
        } catch {}
        try {
          if (currentRunId) await client.steerRun(currentRunId, cleaned, source);
          else await client.steerComputer(cleaned, source);
          pushActionEntry(`${t('skydive.steer')} · ${cleaned}`);
        } catch (err: any) {
          setStatusError(err?.message || t('skydive.steerFailed'));
        }
        return;
      }

      const launch: PendingLaunch = { pending: [] };
      launchRef.current = launch;
      setSending(true);
      setRunStatus('running');
      pushActionEntry(`${t(source === 'voice' ? 'composer.voice' : 'composer.taskMode')} · ${cleaned}`);

      try {
        const startedLive = await client.startSkydiveLive();
        if (launchRef.current !== launch) return;
        if (startedLive?.state) applyComputerState(startedLive.state);

        await client.setComputerCursorSpeed(cursorSpeed).catch(() => {});

        if (launchRef.current !== launch) return;
        const runRes = await client.startRun({
          conversation_id: conversationIdRef.current,
          bot_id: 'direct_model',
          execution_mode: 'execute',
          permission_profile: permissionProfile,
          provider_id: 'gemini_studio',
          model_id: SKYDIVE_AUTO_MODEL,
          user_prompt: cleaned,
          async_mode: true,
          computer_mode: true,
        });

        const rid = runRes?.run_id;
        if (launchRef.current !== launch) {
          if (rid) await client.cancelRun(rid).catch((error) => setStatusError(String(error)));
          return;
        }
        if (!rid) throw new Error(t('skydive.launchFailed'));
        activeRunIdRef.current = rid;
        setActiveRunId(rid);
        runUnsubRef.current?.();
        runUnsubRef.current = client.subscribeRunEvents(rid, 0, (ev) => {
          if (activeRunIdRef.current !== rid) return;
          if (ev.summary) {
            if (
              ev.kind === 'tool_started' ||
              ev.kind === 'tool_completed' ||
              ev.kind === 'computer_updated' ||
              ev.kind === 'computer_takeover_paused'
            ) {
              pushActionEntry(ev.summary);
            }
          }
          if (ev.kind === 'run_completed' || ev.kind === 'run_canceled' || ev.kind === 'run_failed') {
            activeRunIdRef.current = null;
            setActiveRunId(null);
            setSending(false);
            setRunStatus(ev.kind === 'run_failed' ? 'error' : 'idle');
            if (ev.kind === 'run_failed' && ev.summary) {
              setStatusError(ev.summary);
            }
            if (keepExpandedRef.current) {
              setExpanded(true);
              textareaRef.current?.focus();
            }
            runUnsubRef.current?.();
            runUnsubRef.current = null;
          }
        });
        for (const instruction of launch.pending) {
          if (activeRunIdRef.current !== rid || launchRef.current !== launch) break;
          try {
            await client.steerRun(rid, instruction.text, instruction.source);
            pushActionEntry(`${t('skydive.steer')} · ${instruction.text}`);
          } catch (err: any) {
            if (activeRunIdRef.current === rid) setStatusError(err?.message || t('skydive.steerFailed'));
          }
        }
      } catch (err: any) {
        if (launchRef.current !== launch) return;
        setRunStatus('error');
        setStatusError(err?.message || t('skydive.launchFailed'));
      } finally {
        if (launchRef.current === launch) {
          launchRef.current = null;
          setSending(false);
        }
      }
    },
    [
      draft,
      t,
      client,
      checkScreenAndMicPermissions,
      computerState?.active,
      computerState?.phase,
      cursorSpeed,
      permissionProfile,
      applyComputerState,
      pushActionEntry,
    ],
  );

  const toggleMic = useCallback(async () => {
    if (micActive && vadRef.current) {
      voiceEpoch.current++;
      await vadRef.current.stop();
      vadRef.current = null;
      setMicActive(false);
      setMicStarting(false);
      setMicLevel(0);
      return;
    }

    if (!readPersistedPermissionsOnboarded()) {
      setPermissionsOpen(true);
      void checkScreenAndMicPermissions();
      return;
    }
    setMicErrorKind(null);
    setMicErrorMsg('');
    setMicStarting(true);
    try {
      const epoch = ++voiceEpoch.current;
      const ctrl = await startLiveVadCapture({
        onLevel: (rms) => setMicLevel(rms),
        onSpeechStart: () => {
          stopActiveAudio();
        },
        onSpeechCommit: async (capture) => {
          if (!client || !vadRef.current) return;
          const speechEpoch = voiceEpoch.current;
          try {
            const res = await client.transcribeVoice({
              audio_base64: capture.audioBase64 || capture.wavBase64,
              format: capture.format || 'wav',
              hint_lang: locale,
            });
            const transcript = (res?.transcript?.text || '').trim();
            if (transcript && speechEpoch === voiceEpoch.current) {
              await handleSendText(transcript, keepExpandedRef.current, 'voice');
            }
          } catch (err: any) {
            if (speechEpoch === voiceEpoch.current) setStatusError(err?.message || t('skydive.transcriptionFailed'));
          }
        },
        onError: (err) => {
          const info = classifyMicError(err);
          setMicErrorKind(info.code);
          setMicErrorMsg(info.message);
          if (info.code === 'permission_denied') setMicPermissionState('denied');
        },
      });
      if (epoch !== voiceEpoch.current) {
        await ctrl.stop();
        return;
      }
      vadRef.current = ctrl;
      setMicActive(true);
      setMicPermissionState('granted');
    } catch (err: any) {
      const info = classifyMicError(err);
      setMicActive(false);
      setMicErrorKind(info.code);
      setMicErrorMsg(info.message);
      setMicPermissionState(info.code === 'permission_denied' ? 'denied' : 'unavailable');
    } finally {
      setMicStarting(false);
    }
  }, [micActive, client, locale, t, checkScreenAndMicPermissions, handleSendText]);

  const handleSpeedSelect = async (next: 'deliberate' | 'guided' | 'instant') => {
    setCursorSpeed(next);
    if (client) {
      try {
        const res = await client.setComputerCursorSpeed(next);
        if (res?.state) applyComputerState(res.state);
      } catch {}
    }
  };

  const handleEnableMicPermission = useCallback(async () => {
    setMicErrorKind(null);
    setMicErrorMsg('');
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setMicPermissionState('unavailable');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      setMicPermissionState('granted');
      pushActionEntry(t('skydive.micAccessReady'));
    } catch (err: any) {
      const info = classifyMicError(err);
      setMicErrorKind(info.code);
      setMicErrorMsg(info.message);
      setMicPermissionState(info.code === 'permission_denied' ? 'denied' : 'unavailable');
    }
  }, [pushActionEntry, t]);

  const handleCompletePermissionsOnboarding = useCallback(() => {
    if (!screenReady || !client) return;
    writePersistedPermissionsOnboarded();
    autoLiveAttemptedRef.current = true;
    setPermissionsOpen(false);
    textareaRef.current?.focus();
    if (client) {
      void client
        .startSkydiveLive()
        .then((res) => {
          if (res?.state) applyComputerState(res.state);
        })
        .catch(() => {});
    }
  }, [client, applyComputerState, screenReady]);

  const handlePermissionSelect = (next: PermissionProfile) => {
    setPermissionProfile(next);
    writePersistedPermission(next);
    const currentRunId = activeRunIdRef.current;
    if (client && currentRunId) {
      void client.updateRunPolicy(currentRunId, { permission_profile: next }).catch(() => {});
    }
  };

  const handleResumeTakeover = async () => {
    if (!client) return;
    try {
      const res = await client.resumeComputerTakeover();
      if (res?.state) applyComputerState(res.state);
      pushActionEntry(t('skydive.resumed'));
    } catch (err: any) {
      setStatusError(err?.message || t('skydive.resumeFailed'));
    }
  };

  const handleRetryUipi = () => {
    setStatusError(null);
    void handleSendText(
      'Retry using UIA accessibility controls or focus a non-elevated window',
      true,
    );
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setDraft(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(112, Math.max(24, el.scrollHeight))}px`;
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || (e.key === 'Escape' && e.repeat)) return;
    const action = resolveSkydiveKeyAction(e, isRunning, draft);
    if (action === 'newline' || action === 'none') return;
    e.preventDefault();
    if (action === 'send') {
      void handleSendText(undefined, false);
    } else if (action === 'send_keep_expanded') {
      void handleSendText(undefined, true);
    } else if (action === 'abort') {
      void handleAbort();
    } else if (action === 'clear_draft') {
      setDraft('');
    } else if (action === 'close') {
      void handleCloseWindow().catch((err) => setStatusError(String(err)));
    }
  };

  const notice = useMemo(() => {
    if (micErrorKind) {
      const msg =
        micErrorKind === 'permission_denied'
          ? t('voice.permissionDenied')
          : micErrorKind === 'no_device'
            ? t('voice.noDevice')
            : micErrorKind === 'unavailable'
              ? t('voice.unavailable')
              : micErrorMsg || t('voice.unavailable');
      return { kind: 'mic' as const, tone: 'is-uipi', label: msg };
    }
    const nk = (computerState?.notice_kind || '').toLowerCase();
    if (computerState?.uipi_blocked || nk === 'uipi' || nk === 'uipi_blocked') {
      return {
        kind: 'uipi' as const,
        tone: 'is-uipi',
        label: computerState?.notice_message || t('skydive.noticeUipi'),
      };
    }
    if (computerState?.paused_by_user_takeover || nk === 'takeover') {
      return {
        kind: 'takeover' as const,
        tone: 'is-takeover',
        label: computerState?.notice_message || t('skydive.noticeTakeover'),
      };
    }
    if (nk === 'degraded_fallback' || nk === 'vision_degraded' || nk === 'uia_fallback') {
      return {
        kind: 'degraded' as const,
        tone: 'is-degraded',
        label: computerState?.notice_message || t('skydive.noticeDegraded'),
      };
    }
    if (statusError) {
      const label = statusError === 'Please sign in with Google before using Gemini 4 models.'
        ? t('composer.signInRequired') : statusError;
      return { kind: 'error' as const, tone: 'is-uipi', label };
    }
    if (computerState?.verification_ok === true) {
      const isUia = (computerState.verification_mode || '').toLowerCase() === 'uia';
      return {
        kind: 'verified' as const,
        tone: 'is-verified',
        label: isUia ? t('skydive.verifiedUia') : t('skydive.verifiedVisual'),
      };
    }
    if (computerState?.verification_ok === false || (isRunning && computerState?.changed === false)) {
      return {
        kind: 'no_change' as const,
        tone: 'is-neutral',
        label: t('skydive.noticeNoChange'),
      };
    }
    return null;
  }, [micErrorKind, micErrorMsg, computerState, statusError, isRunning, t]);

  const combinedFeed = useMemo(() => {
    const recent = Array.isArray(computerState?.recent_actions)
      ? computerState!.recent_actions
      : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of [...actionFeed, ...recent.slice().reverse()]) {
      const trimmed = String(entry || '').trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= 6) break;
    }
    return out;
  }, [actionFeed, computerState?.recent_actions]);

  const previewSrc = pipFrameUrl || computerState?.screenshot_data_url || null;
  const rawFps =
    typeof computerState?.stream_fps === 'number' && computerState.stream_fps > 0
      ? computerState.stream_fps
      : 0;
  const fps = Number.isInteger(rawFps) ? String(rawFps) : rawFps.toFixed(1);
  const latencyMs =
    typeof computerState?.last_action_ms === 'number' && computerState.last_action_ms > 0
      ? computerState.last_action_ms
      : typeof computerState?.last_capture_ms === 'number' && computerState.last_capture_ms > 0
        ? computerState.last_capture_ms
        : 0;
  const activeGear = (computerState?.active_gear || 'fast').toUpperCase();
  const micSettingsUri = permissionsInfo?.microphone_settings_uri || WINDOWS_MIC_SETTINGS_URI;
  const workingTitleText = isRunning
    ? combinedFeed[0] || t('skydive.working')
    : micActive ? t('skydive.listening') : t('skydive.ready');

  const waveformBars = WAVEFORM_MULTIPLIERS.map((mult, idx) => {
    const base = micActive ? Math.max(0.1875, Math.min(1, micLevel * 12 * mult + 0.1875)) : 0.1875;
    return { idx, scaleY: Number(base.toFixed(3)) };
  });

  if (collapsedOrb) {
    const collapsedContent = (
      <div className="skydive-stack-root is-collapsed" data-testid="skydive-collapsed-root">
        <button
          type="button"
          className={`skydive-orb-collapsed ${isRunning || isSkydiveLive ? 'is-active' : ''}`}
          data-testid="skydive-orb-toggle-btn"
          data-tauri-drag-region
          aria-label={t('skydive.expand')}
          title={t('skydive.expand')}
          onClick={() => setCollapsedOrb(false)}
        >
          <SkydiveEmblem
            size={56}
            active={isRunning || isSkydiveLive}
            animated={windowVisible && (isRunning || micActive)}
          />
        </button>
      </div>
    );
    if (standaloneModal) {
      return (
        <div className="skydive-standalone-backdrop" data-testid="skydive-standalone-screen">
          {collapsedContent}
        </div>
      );
    }
    return <div className="skydive-window-host">{collapsedContent}</div>;
  }

  const stackContent = (
    <div className="skydive-stack-root" data-testid="skydive-stack-root">
      {/* Expandable Live Screen Preview (since_seq deduped) & Action Timeline */}
      {expanded && (showPip && previewSrc || combinedFeed.length > 0) && (
        <div className="skydive-drawer-stack">
          {showPip && previewSrc && (
            <div className="skydive-app-pip" data-testid="skydive-app-pip">
              <img src={previewSrc} alt={t('skydive.preview')} className="skydive-pip-img" />
            </div>
          )}

          {combinedFeed.length > 0 && (
            <div className="skydive-action-feed" data-testid="skydive-action-feed">
              {combinedFeed.map((step, idx) => (
                <div key={`${idx}-${step.slice(0, 16)}`} className="skydive-action-step">
                  <span className={`skydive-step-dot ${idx === 0 && isRunning ? 'is-live' : ''}`} />
                  <span className="skydive-step-text">{step}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Welcome.xaml — Screen Recording & Microphone Access Card */}
      {permissionsOpen && (
        <div
          className="skydive-permissions-card"
          data-testid="skydive-permissions-card"
          role="region"
          aria-label={t('skydive.permissionsTitle')}
        >
          <div className="skydive-permissions-header">
            <div>
              <strong>{t('skydive.permissionsTitle')}</strong>
              <p className="skydive-permissions-sub">
                {t('skydive.helpScreen')}
              </p>
            </div>
            <button
              type="button"
              className="skydive-icon-btn"
              aria-label={t('common.close')}
              onClick={() => setPermissionsOpen(false)}
            >
              <X size={12} />
            </button>
          </div>

          <div className="skydive-permissions-row">
            <div className="skydive-welcome-icon" aria-hidden="true">
              <Monitor size={20} />
            </div>
            <div className="skydive-permissions-meta">
              <span className="skydive-permissions-label">{t('skydive.screenAccess')}</span>
              <span className="skydive-permissions-state">
                {permissionsChecking ? t('skydive.checking') : screenReady ? t('skydive.screenAccessReady') : t('skydive.screenAccessBlocked')}
              </span>
            </div>
            <div className="skydive-permissions-btns">
              {screenReady && <Check size={14} className="skydive-check-success" aria-hidden="true" />}
              {!screenReady && <button
                type="button"
                className="skydive-notice-action-btn is-primary"
                data-testid="skydive-recheck-screen-btn"
                disabled={permissionsChecking}
                onClick={() => void checkScreenAndMicPermissions()}
              >
                {t('skydive.recheck')}
              </button>}
            </div>
          </div>

          <div className="skydive-permissions-row">
            <div className="skydive-welcome-icon" aria-hidden="true">
              <Mic size={19} />
            </div>
            <div className="skydive-permissions-meta">
              <span className="skydive-permissions-label">{t('skydive.micAccess')}</span>
              <span className="skydive-permissions-state">
                {micPermissionState === 'granted'
                  ? t('skydive.micAccessReady')
                  : micPermissionState === 'denied'
                    ? t('skydive.micAccessDenied')
                    : t('skydive.micHint')}
              </span>
            </div>
            <div className="skydive-permissions-btns">
              {micPermissionState === 'granted' ? <Check size={14} className="skydive-check-success" /> : <button
                type="button"
                className="skydive-notice-action-btn"
                data-testid="skydive-enable-mic-btn"
                onClick={() => void handleEnableMicPermission()}
              >
                {t('skydive.enableMic')}
              </button>}
              {micPermissionState === 'denied' && (
                <a
                  href={micSettingsUri}
                  className="skydive-notice-action-btn"
                  data-testid="skydive-open-mic-settings-link"
                  onClick={(e) => {
                    e.preventDefault();
                    void openExternalUrl(micSettingsUri);
                  }}
                >
                  {t('skydive.openMicSettings')}
                </a>
              )}
            </div>
          </div>

          <div className="skydive-permissions-footer">
            <button
              type="button"
              className="skydive-menu-row-btn"
              data-testid="skydive-continue-no-voice-btn"
              disabled={permissionsChecking || !screenReady}
              onClick={handleCompletePermissionsOnboarding}
            >
              {micPermissionState === 'granted' ? t('skydive.continue') : t('skydive.continueWithoutVoice')}
            </button>
          </div>
        </div>
      )}

      {/* Options Menu (Cursor Speed, Permissions, Check Permissions, Feedback, Quit — ZERO model picker) */}
      {optionsOpen && (
        <div className="skydive-options-menu" data-testid="skydive-options-menu" role="menu">
          <div className="skydive-option-group">
            <span className="skydive-option-label">{t('skydive.cursorSpeed')}</span>
            <div className="skydive-option-pills">
              {SKYDIVE_SPEED_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`skydive-option-pill ${cursorSpeed === opt.value ? 'active' : ''}`}
                  data-testid={`skydive-speed-opt-${opt.value}`}
                  onClick={() => void handleSpeedSelect(opt.value)}
                >
                  {t(opt.labelKey, opt.fallback)}
                </button>
              ))}
            </div>
          </div>

          <div className="skydive-option-group">
            <span className="skydive-option-label">{t('skydive.permissionsMenu')}</span>
            <div className="skydive-option-pills">
              {SKYDIVE_PERMISSION_OPTIONS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  className={`skydive-option-pill ${permissionProfile === p.value ? 'active' : ''}`}
                  onClick={() => handlePermissionSelect(p.value)}
                >
                  {t(p.value === 'full_access' ? 'skydive.full_access' : p.value === 'auto_approve' ? 'skydive.auto_approve' : 'skydive.ask_every_time')}
                </button>
              ))}
            </div>
          </div>

          <div className="skydive-option-footer">
            <button
              type="button"
              className="skydive-menu-row-btn"
              data-testid="skydive-check-permissions-btn"
              onClick={() => {
                setOptionsOpen(false);
                setFeedbackOpen(false);
                setPermissionsOpen(true);
                void checkScreenAndMicPermissions();
              }}
            >
              <CheckCircle2 size={13} />
              <span>{t('skydive.checkPermissions')}</span>
            </button>
            <button
              type="button"
              className="skydive-menu-row-btn"
              data-testid="skydive-open-feedback-btn"
              onClick={() => {
                setOptionsOpen(false);
                setPermissionsOpen(false);
                setFeedbackOpen(true);
                setFeedbackSubmitted(false);
              }}
            >
              <MessageSquarePlus size={13} />
              <span>{t('skydive.feedback')}</span>
            </button>
            <button
              type="button"
              className="skydive-menu-row-btn is-danger"
              data-testid="skydive-quit-btn"
              onClick={() => void handleQuitSkydive()}
            >
              <LogOut size={13} />
              <span>{t('skydive.quit')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Inline Feedback Sheet */}
      {feedbackOpen && (
        <div className="skydive-feedback-sheet" data-testid="skydive-feedback-sheet">
          <div className="skydive-feedback-header">
            <strong>{t('skydive.whatHappened')}</strong>
            <button
              type="button"
              className="skydive-icon-btn"
              onClick={() => setFeedbackOpen(false)}
              aria-label={t('common.close')}
            >
              <X size={12} />
            </button>
          </div>
          <div className="skydive-option-pills">
            <button
              type="button"
              className={`skydive-option-pill ${feedbackRating === 'good' ? 'active' : ''}`}
              data-testid="skydive-feedback-good-btn"
              onClick={() => setFeedbackRating('good')}
            >
              <ThumbsUp size={11} /> {t('skydive.workedWell')}
            </button>
            <button
              type="button"
              className={`skydive-option-pill ${feedbackRating === 'improve' ? 'active' : ''}`}
              data-testid="skydive-feedback-improve-btn"
              onClick={() => setFeedbackRating('improve')}
            >
              <ThumbsDown size={11} /> {t('skydive.needsImprovement')}
            </button>
          </div>
          <textarea
            rows={2}
            className="skydive-feedback-textarea"
            placeholder={t('skydive.whatHappened')}
            value={feedbackText}
            onChange={(e) => setFeedbackText(e.target.value)}
          />
          {copyFailed && <span role="alert">{t('skydive.copyError')}</span>}
          <div className="skydive-feedback-footer">
            <div className="skydive-session-id">
              <span>
                {t('skydive.session')} <code>{sessionIdRef.current}</code>
              </span>
              <button
                type="button"
                className="skydive-notice-action-btn"
                data-testid="skydive-copy-session-btn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(sessionIdRef.current);
                    setCopyFailed(false);
                  } catch {
                    setCopyFailed(true);
                    return;
                  }
                  setFeedbackCopied(true);
                  window.setTimeout(() => setFeedbackCopied(false), 1600);
                }}
              >
                {feedbackCopied ? <Check size={10} /> : <Copy size={10} />}
                {feedbackCopied ? t('skydive.copied') : t('skydive.copy')}
              </button>
            </div>
            <button
              type="button"
              className="skydive-notice-action-btn is-primary"
              disabled={feedbackSubmitted || (!feedbackText.trim() && !feedbackRating)}
              onClick={() => {
                try {
                  const key = 'skydive_local_feedback_v1';
                  const entries = JSON.parse(localStorage.getItem(key) || '[]');
                  localStorage.setItem(key, JSON.stringify([
                    { session: sessionIdRef.current, note: feedbackText.trim(), rating: feedbackRating, at: Date.now() },
                    ...entries.slice(0, 19),
                  ]));
                } catch {
                  setStatusError(t('skydive.feedbackFail'));
                  return;
                }
                setFeedbackSubmitted(true);
                setFeedbackText('');
                setFeedbackRating(null);
                window.setTimeout(() => { setFeedbackOpen(false); setFeedbackSubmitted(false); }, 900);
              }}
            >
              {feedbackSubmitted ? t('common.saved') : t('skydive.saveLocal')}
            </button>
          </div>
        </div>
      )}

      {/* TaskPill.xaml + TaskWorkingTitle.xaml (3-pass 3.6s compositor opacity shimmer) */}
      {(isRunning || micActive || (isSkydiveLive && expanded && showPip)) && (
        <div
          className="skydive-task-pill"
          data-testid="skydive-task-pill"
          data-tauri-drag-region
        >
          <button
            type="button"
            className="skydive-task-pill-expand"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? t('skydive.collapseActivity') : t('skydive.expandActivity')}
          >
            <span className="skydive-working-title-shimmer" data-testid="skydive-working-title">
              <span className="skydive-wt-pass skydive-wt-leading" aria-hidden="true">
                {workingTitleText}
              </span>
              <span className="skydive-wt-pass skydive-wt-middle">{workingTitleText}</span>
              <span className="skydive-wt-pass skydive-wt-trailing" aria-hidden="true">
                {workingTitleText}
              </span>
            </span>
          </button>

          {rawFps > 0 && <span className="skydive-telemetry-pill num-tabular">
            <Activity size={10} /> {fps} FPS &middot; {activeGear}
            {latencyMs > 0 ? ` · ${latencyMs}ms` : ''}
          </span>}

          {permissionProfile === 'full_access' && (
            <span
              className="full-access-pill"
              style={{ minHeight: 18, padding: '1px 6px', fontSize: 10 }}
            >
              {t('composer.fullAccessIndicator')}
            </span>
          )}

          {isRunning && (
            <button
              type="button"
              className="skydive-task-pill-stop"
              data-testid="skydive-task-stop-btn"
              aria-label={t('skydive.stop')}
              onClick={() => void handleAbort()}
            >
              <span className="skydive-stop-glyph is-mini" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* NoticePill.xaml (#37393B fill, #EBEBEB title, #9B9C9D reason, #FF8487 bold blocked, #92C7F9 CTA) */}
      {notice && (
        <div
          className={`skydive-notice-pill ${notice.tone}`}
          data-testid="skydive-app-notice-pill"
          data-notice-kind={notice.kind}
          role={
            notice.kind === 'uipi' || notice.kind === 'mic' || notice.kind === 'error'
              ? 'alert'
              : 'status'
          }
        >
          {notice.kind === 'uipi' ? (
            <ShieldAlert size={13} className="skydive-notice-icon" />
          ) : notice.kind === 'verified' ? (
            <CheckCircle2 size={13} className="skydive-notice-icon" />
          ) : (
            <AlertTriangle size={13} className="skydive-notice-icon" />
          )}
          <span className="skydive-notice-body">
            {notice.kind === 'uipi' ? (
              <>
                <span className="skydive-notice-verdict">
                  <strong className="skydive-notice-blocked">{t('skydive.blocked')}</strong>
                </span>
                <span className="skydive-notice-reason">{notice.label}</span>
              </>
            ) : (
              <span className="skydive-notice-reason">{notice.label}</span>
            )}
          </span>
          {notice.kind === 'uipi' && (
            <button
              type="button"
              className="skydive-notice-action-btn is-primary"
              onClick={handleRetryUipi}
            >
              {t('skydive.recheck')}
            </button>
          )}
          {notice.kind === 'takeover' && (
            <button
              type="button"
              className="skydive-notice-action-btn is-primary"
              data-testid="skydive-resume-btn"
              onClick={() => void handleResumeTakeover()}
            >
              <Play size={10} /> {t('skydive.resume')}
            </button>
          )}
          {notice.kind === 'mic' && (
            <button
              type="button"
              className="skydive-notice-action-btn is-primary"
              data-testid="skydive-mic-retry-btn"
              onClick={() => void toggleMic()}
            >
              <RefreshCw size={10} /> {t('voice.retryMic')}
            </button>
          )}
        </div>
      )}

      {/* Skydive.xaml + ComposerMaterial.xaml Floating Frosted Pill Capsule */}
      <div
        className={`skydive-app-shell ${isRunning || isSkydiveLive ? 'is-active' : ''}`}
        data-testid="skydive-app-shell"
        role="dialog"
        aria-label="Skydive Computer Use"
      >
        {/* Top-right 20x20 floating circular Close FAB (-6px, -6px matching Skydive.xaml) */}
        <button
          type="button"
          className="skydive-close-fab"
          data-testid="skydive-window-close-btn"
          title={isRunning ? t('skydive.stop') : t('skydive.quit')}
          aria-label={isRunning ? t('skydive.stop') : t('skydive.quit')}
          onClick={() => void handleCloseWindow().catch((err) => setStatusError(String(err)))}
        >
          {isRunning ? <Square size={9} /> : <X size={11} strokeWidth={2.2} />}
        </button>

        {/* Left Blossom Orb button (collapses to 56x56 floating orb, draggable via drag region) */}
        <button
          type="button"
          className="skydive-orb-dock-btn"
          data-testid="skydive-orb-toggle-btn"
          data-tauri-drag-region
          title={t('skydive.collapse')}
          aria-label={t('skydive.collapse')}
          onClick={() => setCollapsedOrb(true)}
        >
          <SkydiveEmblem
            size={30}
            active={isRunning || isSkydiveLive}
            animated={windowVisible && (isRunning || micActive)}
          />
        </button>

        {/* Center Input Field + [Esc] to stop badge */}
        <div className="skydive-capsule-field">
          <textarea
            ref={textareaRef}
            rows={1}
            className="skydive-composer-input"
            data-testid="skydive-composer-input"
            aria-label={isRunning ? t('skydive.steeringPlaceholder') : t('skydive.controlComputer')}
            placeholder={isRunning ? '' : t('skydive.controlComputer')}
            value={draft}
            onChange={handleTextareaChange}
            onKeyDown={handleComposerKeyDown}
          />
          {isRunning && !draft.trim() && (
            <div className="skydive-stop-hint" data-testid="skydive-stop-hint" aria-hidden="true">
              <span className="skydive-stop-keycap">Esc</span>
              <span className="skydive-stop-label">{t('skydive.toStop')}</span>
            </div>
          )}
        </div>

        {/* Right Toolbar (Mic + StartingVoice / 4-bar Waveform + Steer/Stop/Send + PiP + Options) */}
        <div className="skydive-capsule-toolbar">
          <button
            type="button"
            className={`skydive-mic-btn ${micActive ? 'is-live' : ''} ${micStarting ? 'is-starting' : ''}`}
            data-testid="skydive-mic-btn"
            aria-pressed={micActive}
            title={micActive ? t('skydive.voiceStop') : t('skydive.voiceStart')}
            aria-label={micActive ? t('skydive.voiceStop') : t('skydive.voiceStart')}
            onClick={() => void toggleMic()}
          >
            {micStarting ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 12 12"
                fill="none"
                className="skydive-starting-voice"
                data-testid="skydive-mic-starting"
                aria-hidden="true"
              >
                <circle cx="6" cy="6" r="5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.25" />
                <path
                  d="M11 6 A5 5 0 1 1 6 1"
                  stroke="currentColor"
                  strokeOpacity="0.85"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
            ) : micActive ? (
              <span
                className="skydive-mic-waveform"
                data-testid="skydive-mic-waveform"
                aria-hidden="true"
              >
                {waveformBars.map((bar) => (
                  <span
                    key={bar.idx}
                    className="skydive-wave-bar"
                    style={{ transform: `scaleY(${bar.scaleY})` }}
                  />
                ))}
              </span>
            ) : (
              <Mic size={14} />
            )}
          </button>

          {standaloneModal && (
            <button
              type="button"
              className="skydive-icon-btn is-capsule"
              data-testid="skydive-popout-btn"
              title={t('skydive.popOut')}
              aria-label={t('skydive.popOut')}
              onClick={() => {
                if (typeof window !== 'undefined') {
                  window.open(
                    '?window=skydive',
                    'gemini_bots_skydive',
                    'width=640,height=440,menubar=no,toolbar=no,location=no,status=no,resizable=yes',
                  );
                }
              }}
            >
              <ExternalLink size={12} />
            </button>
          )}

          <button
            type="button"
            className={`skydive-icon-btn is-capsule ${showPip ? 'is-on' : ''}`}
            data-testid="skydive-pip-toggle-btn"
            title={showPip ? t('skydive.hidePreview') : t('skydive.livePip')}
            aria-label={showPip ? t('skydive.hidePreview') : t('skydive.livePip')}
            onClick={() => {
              setExpanded(true);
              setShowPip((v) => !v);
            }}
          >
            {showPip ? <EyeOff size={12} /> : <Eye size={12} />}
          </button>

          <button
            type="button"
            className={`skydive-icon-btn is-capsule ${optionsOpen ? 'is-on' : ''}`}
            data-testid="skydive-options-btn"
            title={t('skydive.options')}
            aria-label={t('skydive.options')}
            aria-expanded={optionsOpen}
            onClick={() => {
              setFeedbackOpen(false);
              setPermissionsOpen(false);
              setOptionsOpen((v) => !v);
            }}
          >
            <MoreHorizontal size={13} />
          </button>

          {isRunning ? (
            <div className="skydive-running-actions">
              {draft.trim().length > 0 && (
                <button
                  type="button"
                  className="skydive-steer-btn"
                  data-testid="skydive-steer-btn"
                  aria-label={t('skydive.steer')}
                  onClick={() => void handleSendText(undefined, keepExpandedRef.current, 'text')}
                >
                  <ArrowUp size={11} strokeWidth={2.5} />
                  <span>{t('skydive.steer')}</span>
                </button>
              )}
              <button
                type="button"
                className="skydive-stop-btn"
                data-testid="skydive-stop-btn"
                aria-label={t('skydive.stop')}
                onClick={() => void handleAbort()}
              >
                <span className="skydive-stop-glyph" aria-hidden="true" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="skydive-send-btn"
              data-testid="skydive-send-btn"
              aria-label={t('skydive.send')}
              disabled={!draft.trim()}
              onClick={() => void handleSendText(undefined, false, 'text')}
            >
              <ArrowUp size={13} strokeWidth={2.6} />
            </button>
          )}
        </div>

        {/* Bottom centered 120x2px SubmissionGlow shimmer while running (Skydive.xaml lines 20-33) */}
        {isRunning && <div className="skydive-app-submission-glow" aria-hidden="true" />}
      </div>
    </div>
  );

  if (standaloneModal) {
    return (
      <div className="skydive-standalone-backdrop" data-testid="skydive-standalone-screen">
        {stackContent}
      </div>
    );
  }

  return <div className="skydive-window-host">{stackContent}</div>;
};

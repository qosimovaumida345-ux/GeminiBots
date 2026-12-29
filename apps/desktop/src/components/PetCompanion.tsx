import { useCharacter, characterSize, readCharacter, type CharacterSettings } from './CharacterStudio';
import { AUTO_EXTRA_POSES, AUTO_POSE_CATALOG } from '../lib/autoPoses';
import { useCompanionSurface, computeSeatMetrics } from './companionSurface';
import { stopActiveAudio } from '../lib/voiceRecorder';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import {
  Camera,
  CheckCircle2,
  ClipboardCheck,
  EyeOff,
  ExternalLink,
  GripHorizontal,
  Mic,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import {
  BotAvatarConfig,
  BotMood,
  GeminiBot3D,
  getDefaultAvatarForBot,
  normalizeBotFinish,
} from './GeminiBot3D';
import { renderSafeMarkdown } from '../lib/markdown';
import { playVoiceDataUrl, startVoiceCapture } from '../lib/voiceRecorder';
import {
  PetStatusInfo,
  RuntimeApiClient,
  detectRuntimeConnection,
  getPetWindowVisible,
  isTauriEnvironment,
  openMainWindowFromPet,
  setPetWindowVisible,
} from '../lib/runtime';

const AutoCharacter = React.lazy(() => import('./AutoCharacter'));
type ClipboardMode = 'explain' | 'translate' | 'fix';

export const PET_IDLE_SLEEP_MS = 45_000;
export const PET_CELEBRATE_MS = 2_200;

function parseBotAvatar(botId: string, raw?: { shape: string; finish: string } | string | null): BotAvatarConfig {
  if (raw) {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && parsed.shape) {
        return {
          shape: parsed.shape,
          finish: normalizeBotFinish(parsed.finish),
        };
      }
    } catch {}
  }
  return getDefaultAvatarForBot(botId);
}

export function mapPetMood(status?: PetStatusInfo | null): BotMood {
  const rawMood = (status?.mood || '').trim().toLowerCase();
  const runStatus = (status?.run?.status || '').trim().toLowerCase();

  if (runStatus === 'queued' || runStatus === 'retrying') return 'thinking';
  if (runStatus === 'running') return 'working';
  if (runStatus === 'waiting_approval' || runStatus === 'waiting_handover' || runStatus === 'waiting_choice') return 'waiting';
  if (runStatus === 'failed' || runStatus === 'interrupted') return 'error';

  if (rawMood === 'thinking' || rawMood === 'queued' || rawMood === 'retrying') return 'thinking';
  if (rawMood === 'working' || rawMood === 'executing' || rawMood === 'running') return 'working';
  if (
    rawMood === 'waiting' ||
    rawMood === 'awaiting_approval' ||
    rawMood === 'waiting_approval' ||
    rawMood === 'waiting_handover' ||
    rawMood === 'waiting_choice'
  ) {
    return 'waiting';
  }
  if (rawMood === 'error' || rawMood === 'failed' || rawMood === 'interrupted') return 'error';
  if (rawMood === 'listening') return 'listening';
  if (rawMood === 'sleeping') return 'sleeping';
  if (rawMood === 'happy' || rawMood === 'completed') return 'happy';

  if (runStatus === 'completed') return 'happy';
  return 'idle';
}

function getPetStatusLabel(mood: BotMood, celebrating: boolean, computerActive?: boolean): string {
  if (celebrating) return 'Done!';
  if (computerActive && (mood === 'working' || mood === 'thinking')) return 'Controlling OS';
  switch (mood) {
    case 'working':
      return 'Working';
    case 'thinking':
      return 'Thinking';
    case 'waiting':
      return 'Waiting';
    case 'listening':
      return 'Listening';
    case 'happy':
      return 'Happy';
    case 'error':
      return 'Attention';
    case 'sleeping':
      return 'Sleeping';
    default:
      return 'Ready';
  }
}

type PetDragResult = { snapped?: boolean; walk?: number | null; x?: number; y?: number };

async function startPetWindowDrag(
  auto: boolean,
  snapAnchor = 0,
  snapHeadroom = 0,
): Promise<PetDragResult | null> {
  if (!isTauriEnvironment()) return null;
  // Both AUTO and Spark use the borderless native drag command (never startDragging/HTCAPTION).
  return await invoke<PetDragResult>('drag_pet_window', {
    snapEnabled: auto,
    snapAnchor: auto ? snapAnchor : 0,
    snapHeadroom: auto ? snapHeadroom : 0,
  });
}

function redactClipboardFallback(raw: string): string {
  return raw
    .replace(/\b(sk-(?:proj-|live-|test-|or-v1-)?[A-Za-z0-9_-]{8})[A-Za-z0-9_-]{8,}\b/g, '$1***')
    .replace(/\b(nvapi-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]{8,}\b/g, '$1***')
    .replace(/\b(AIza[0-9A-Za-z_-]{6})[0-9A-Za-z_-]{14,}\b/g, '$1***')
    .replace(/\b((?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{6})[A-Za-z0-9_]{12,}\b/g, '$1***')
    .replace(/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{12}\b/g, '$1***');
}

export function buildClipboardMicroReply(rawText: string, mode: ClipboardMode): string {
  const text = (rawText || '').trim();
  if (!text) {
    return 'Clipboard is empty. Copy a snippet, error, or message and click **Analyze Clipboard**.';
  }
  const preview = text.length > 140 ? `${text.slice(0, 140)}…` : text;
  const isErrorLike = /\b(error|exception|traceback|failed|exit code|typeerror|syntaxerror|panicked|cannot find)\b/i.test(text);
  const isCodeLike = /[{};()=>]|^\s*(?:import|export|const|let|fn|def|class|function)\b/m.test(text);
  const isUrlLike = /^https?:\/\/\S+$/i.test(text);
  const lineCount = text.split(/\r?\n/).length;

  if (mode === 'translate') {
    const hasCyrillic = /[\u0400-\u04FF]/.test(text);
    const hasUzLatin = /\b(?:va|uchun|bilan|qilish|ilova|ishlaydi|yaxshi|kerak)\b/i.test(text);
    const detected = hasCyrillic ? 'Russian / Cyrillic' : hasUzLatin ? 'Uzbek (Latin)' : 'English / Code';
    return `**Translate (${detected} -> EN/UZ):**\n\n\`${preview}\`\n\nReady to translate full ${text.length} chars (${lineCount} line${lineCount > 1 ? 's' : ''}) in Studio when needed.`;
  }

  if (mode === 'fix') {
    if (isErrorLike) {
      return `**Fix Diagnosis:** Detected an error/failure trace (${lineCount} line${lineCount > 1 ? 's' : ''}). Check null/undefined guards, imports, or failing command args near:\n\n\`${preview}\``;
    }
    if (isCodeLike) {
      return `**Code Fix Check:** Inspect types, error handling, and boundary checks in the ${lineCount}-line snippet:\n\n\`${preview}\``;
    }
    return `**Polish & Fix:** Cleaned ${text.length} chars for clarity and formatting:\n\n\`${preview}\``;
  }

  // explain
  const kindLabel = isErrorLike
    ? 'Error / Log Trace'
    : isUrlLike
      ? 'Web URL'
      : isCodeLike
        ? 'Code Snippet'
        : 'Text Note';
  return `**${kindLabel}** (${lineCount} line${lineCount > 1 ? 's' : ''}, ${text.length} chars):\n\n\`${preview}\``;
}

const AUTO_POSE_SHORT_LABELS: Record<string, string> = {
  RelaxedIdle: 'Idle',
  PeaceSign: 'Peace',
  HandsOnHips: 'Hips',
  Salute: 'Salute',
  Bow: 'Bow',
  HeartCheer: 'Cheer',
  CatPaws: 'Cat Paws',
  ShyFidget: 'Shy',
  DeepThink: 'Think',
  LookAround: 'Look',
  CozyStretch: 'Stretch',
  HappyBounce: 'Bounce',
  VictorySpin: 'Spin',
  DanceSway: 'Dance',
  GreetingWave: 'Wave',
  SleepyYawn: 'Yawn',
};

const AUTO_POSE_DRAWER_ORDER: readonly string[] = [
  'PeaceSign',
  'GreetingWave',
  'HandsOnHips',
  'Salute',
  'Bow',
  'CatPaws',
  'HeartCheer',
  'DanceSway',
  'VictorySpin',
  'CozyStretch',
  'HappyBounce',
  'ShyFidget',
  'DeepThink',
  'LookAround',
  'SleepyYawn',
  'RelaxedIdle',
];

const AUTO_POSE_SHOWCASE_ITEMS: readonly { clip: string; timeSec: number; fallbackLabel: string }[] = [
  { clip: 'RelaxedIdle', timeSec: 1.0, fallbackLabel: 'Relaxed Idle' },
  { clip: 'PeaceSign', timeSec: 1.3, fallbackLabel: 'Peace Sign' },
  { clip: 'HandsOnHips', timeSec: 1.4, fallbackLabel: 'Hands on Hips' },
  { clip: 'Salute', timeSec: 1.2, fallbackLabel: 'Salute' },
  { clip: 'Bow', timeSec: 1.25, fallbackLabel: 'Bow' },
  { clip: 'CatPaws', timeSec: 1.3, fallbackLabel: 'Cat Paws' },
  { clip: 'HeartCheer', timeSec: 1.2, fallbackLabel: 'Heart Cheer' },
  { clip: 'CozyStretch', timeSec: 1.4, fallbackLabel: 'Cozy Stretch' },
  { clip: 'DanceSway', timeSec: 0.8, fallbackLabel: 'Dance Sway' },
];

const SHOWCASE_AUTO_CONFIG: CharacterSettings = {
  model: 'B1',
  revision: 0,
  size: 200,
  previewClip: 'Wave',
  previewNonce: 0,
  resetViewNonce: 0,
  economy: true,
  quiet: true,
  voice: '',
  language: 'uz',
  rate: 1,
  position: 'free',
  seat: 'swing',
  movement: true,
  fullscreen: false,
  personality: 'calm',
};

function getAutoPoseDrawerItems() {
  const byId = new Map<string, (typeof AUTO_POSE_CATALOG)[number]>(
    AUTO_POSE_CATALOG.map((pose) => [pose.id, pose]),
  );
  const ordered = AUTO_POSE_DRAWER_ORDER.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
  for (const id of AUTO_EXTRA_POSES) {
    if (!ordered.some((p) => p.id === id) && byId.has(id)) ordered.push(byId.get(id)!);
  }
  return ordered;
}

const AutoPoseShowcase: React.FC = () => {
  const mouthLevel = useRef<number | null>(null);
  const catalogById = useMemo(
    () => new Map<string, (typeof AUTO_POSE_CATALOG)[number]>(AUTO_POSE_CATALOG.map((pose) => [pose.id, pose])),
    [],
  );

  return (
    <main className="auto-pose-showcase" data-testid="auto-pose-showcase">
      <header className="auto-pose-showcase-header">
        <span className="auto-pose-showcase-badge">QA</span>
        <h1>AUTO · B1 Anime Pose Gallery</h1>
      </header>
      <section className="auto-pose-showcase-grid" aria-label="AUTO B1 anime pose showcase">
        {AUTO_POSE_SHOWCASE_ITEMS.map((item) => {
          const meta = catalogById.get(item.clip);
          const label = meta?.label ?? item.fallbackLabel;
          return (
            <article className="auto-pose-showcase-card" key={item.clip} data-pose={item.clip}>
              <div className="auto-pose-showcase-canvas-wrap">
                <React.Suspense fallback={<span className="auto-pose-showcase-loading">Loading…</span>}>
                  <AutoCharacter
                    config={SHOWCASE_AUTO_CONFIG}
                    mood="idle"
                    celebrating={false}
                    dragging={false}
                    speaking={false}
                    viseme=""
                    mouthLevel={mouthLevel}
                    seated={false}
                    walking={false}
                    hidden={false}
                    reply=""
                    forcedClip={item.clip}
                    forcedTimeSec={item.timeSec}
                    resetViewNonce={0}
                    fallback={<span className="auto-pose-showcase-loading">Unavailable</span>}
                  />
                </React.Suspense>
              </div>
              <div className="auto-pose-showcase-meta">
                <span className="auto-pose-showcase-label">{label}</span>
                <span className="auto-pose-showcase-sub">
                  {item.clip} · {item.timeSec.toFixed(2).replace(/0$/, '')}s
                </span>
              </div>
            </article>
          );
        })}
      </section>
    </main>
  );
};

export const PetCompanion: React.FC<{ initialPet?: PetStatusInfo | null }> = ({
  initialPet = null,
}) => {
  const isPoseShowcase =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('auto_pose_showcase') === '1';
  if (isPoseShowcase) return <AutoPoseShowcase />;
  return <PetCompanionStage initialPet={initialPet} />;
};

const PetCompanionStage: React.FC<{ initialPet?: PetStatusInfo | null }> = ({
  initialPet = null,
}) => {
  const clientRef = useRef<RuntimeApiClient | null>(null);
  const [pet, setPet] = useState<PetStatusInfo | null>(initialPet);
  const [config,saveConfig] = useCharacter();
  useEffect(() => {
    const sync = () => {
      document.documentElement.dataset.winterTheme = String(localStorage.getItem('minis.winter') !== 'off');
      document.documentElement.dataset.reducedMotion = String(localStorage.getItem('minis.reducedMotion') === 'true');
    };
    sync();
    window.addEventListener('storage',sync);
    return () => window.removeEventListener('storage',sync);
  }, []);
  // The most recent run supplies activity and reply metadata, never the model.
  const auto = config.model === 'B1';
  const [diveMood,setDiveMood] = useState<BotMood | ''>('');
  useEffect(() => {
    if (!isTauriEnvironment() || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('minis-pet-state');
    let expires = 0;
    channel.onmessage = ({data}) => {
      if (!['','waiting','thinking','working','happy','listening'].includes(data)) return;
      window.clearTimeout(expires);
      setDiveMood(data);
      if (data === 'happy') expires = window.setTimeout(() => setDiveMood(''),2300);
    };
    channel.postMessage('query');
    return () => { window.clearTimeout(expires); channel.close(); };
  }, []);
  const [dragging, setDragging] = useState(false);
  // Start hidden in Tauri to match .visible(false) so hidden pet has zero GLB/WebGL/poll/IPC drain.
  const [petVisible, setPetVisible] = useState<boolean>(() => !isTauriEnvironment());
  const [hasBeenShown, setHasBeenShown] = useState<boolean>(() => !isTauriEnvironment());
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void tauriListen<{ visible?: boolean }>('pet-visibility-changed', ({ payload }) => {
      if (disposed || typeof payload?.visible !== 'boolean') return;
      setPetVisible(payload.visible);
      if (payload.visible) setHasBeenShown(true);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    void getPetWindowVisible().then((vis) => {
      if (disposed) return;
      setPetVisible(vis);
      if (vis) setHasBeenShown(true);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  useEffect(() => {
    if (!isTauriEnvironment() || !petVisible || dragging) return;
    const timer = window.setTimeout(
      () => void invoke('resize_pet_window', { size: config.size, auto }).catch(() => undefined),
      90,
    );
    return () => window.clearTimeout(timer);
  }, [config.size, auto, dragging, petVisible]);
  const [speaking,setSpeaking] = useState(false);
  const [viseme,setViseme] = useState('');
  const mouthLevel = useRef<number | null>(null);
  const [dismissedStamp, setDismissedStamp] = useState<string>('');
  const [hovering, setHovering] = useState(false);
  const leaveTimer = useRef(0);
  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  const [isSleeping, setIsSleeping] = useState(() => mapPetMood(initialPet) === 'sleeping');
  const [celebrating, setCelebrating] = useState(false);
  const [settledHappyRunId, setSettledHappyRunId] = useState<string | null>(() => {
    if (!initialPet?.run || initialPet.run.status?.toLowerCase() !== 'completed') return null;
    const endedAtMs = initialPet.run.ended_at ? Date.parse(initialPet.run.ended_at) : NaN;
    return Number.isFinite(endedAtMs) && Date.now() - endedAtMs > 15_000
      ? initialPet.run.id
      : null;
  });

  const [clipOpen, setClipOpen] = useState(false);
  const [poseDrawerOpen, setPoseDrawerOpen] = useState(false);
  const [clipBusy, setClipBusy] = useState(false);
  const [clipText, setClipText] = useState('');
  const [clipMode, setClipMode] = useState<ClipboardMode>('explain');
  const [clipError, setClipError] = useState('');

  // F19 Quick Macros & F20 Hands-Free Voice state
  const [macroBusy, setMacroBusy] = useState(false);
  const [macroNotice, setMacroNotice] = useState('');
  const [macroError, setMacroError] = useState('');
  const [handsfreeStage, setHandsfreeStage] = useState<'idle' | 'listening' | 'working' | 'happy' | 'error'>('idle');
  const [handsfreeText, setHandsfreeText] = useState('');
  const handsfreeInFlightRef = useRef(false);
  const triggerHandsfreeRef = useRef<() => Promise<void>>(async () => {});
  const voiceGeneration = useRef(0);
  const captureRef = useRef<Awaited<ReturnType<typeof startVoiceCapture>> | null>(null);
  const endMouth = useRef<number | undefined>(undefined);
  const intro = useRef<{abort: AbortController; context: AudioContext; frame: number} | null>(null);
  const stopVoice = useCallback(() => {
    voiceGeneration.current++;
    const activeIntro = intro.current;
    intro.current = null;
    if (activeIntro) {
      activeIntro.abort.abort();
      cancelAnimationFrame(activeIntro.frame);
      void activeIntro.context.close().catch(() => undefined);
    }
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture) void capture.stop().catch(() => undefined);
    stopActiveAudio();
    window.speechSynthesis?.cancel();
    window.clearTimeout(endMouth.current);
    setSpeaking(false);
    setViseme('');
    mouthLevel.current = null;
    setHandsfreeStage('idle');
  }, []);
  useEffect(() => () => stopVoice(), [stopVoice,config.model,config.quiet,auto]);
  useEffect(() => {
    if (['waiting','listening','thinking','working'].includes(diveMood)) stopVoice();
  }, [diveMood,stopVoice]);
  const speakLocal = (text:string, generation:number) => {
    if (!config.voice) return;
    const language = /[а-яё]/i.test(text) && !/[ўғқҳ]/i.test(text) ? 'ru' :
      /[ўғқҳ]|[og]['‘’ʻ]/i.test(text) ? 'uz' : config.language;
    const voices = window.speechSynthesis?.getVoices().filter(v => v.localService && v.lang.toLowerCase().startsWith(language));
    const voice = voices?.find(v => v.voiceURI === config.voice);
    if (!voice) { setMacroNotice('Local voice unavailable. Subtitles only.'); return; }
    const speech = new SpeechSynthesisUtterance(text);
    speech.voice=voice; speech.lang=voice.lang; speech.rate=config.rate;
    speech.onstart=()=>{ if (generation===voiceGeneration.current) setSpeaking(true); };
    speech.onboundary=e=>{
      if (generation!==voiceGeneration.current) return;
      // Word timing is supplied by the local voice. Vowels are an approximation.
      const vowel = text.slice(e.charIndex,e.charIndex+(e.charLength || 8)).toLowerCase().match(/[aiueoаиуеоыэ]/)?.[0] || '';
      const index='аиуеоыэ'.indexOf(vowel);
      setViseme(vowel && index>=0 ? 'AIUEOIE'[index] : vowel.toUpperCase());
      window.clearTimeout(endMouth.current);
      endMouth.current=window.setTimeout(()=>setViseme(''),165);
    };
    speech.onend=speech.onerror=()=>{
      if (generation===voiceGeneration.current) {setSpeaking(false);setViseme('');}
    };
    window.speechSynthesis.speak(speech);
  };
  const playIntroduction = async () => {
    if (intro.current) { stopVoice(); return; }
    if (handsfreeInFlightRef.current || speaking || diveMood || pet?.computer_active) return;
    stopVoice();
    const generation = voiceGeneration.current;
    setMacroError('');
    try {
      const context = new AudioContext();
      const current = {context, abort:new AbortController(), frame:0};
      intro.current = current;
      setSpeaking(true);
      await context.resume();
      const file = await fetch('/companions/AUTO-UZ.wav', {signal:current.abort.signal});
      if (!file.ok) throw Error('Missing introduction');
      const buffer = await context.decodeAudioData(await file.arrayBuffer());
      if (intro.current !== current || generation !== voiceGeneration.current) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      const meter = context.createAnalyser();
      meter.fftSize = 1024;
      const samples = new Float32Array(meter.fftSize);
      source.connect(meter).connect(context.destination);
      // Adaptive amplitude, with separate attack/release: quiet clips still
      // articulate, pauses close the mouth, and no React render is needed per sample.
      let peak = .05, open = 0;
      const animate = () => {
        if (intro.current !== current) return;
        meter.getFloatTimeDomainData(samples);
        let power = 0;
        for (const v of samples) power += v*v;
        const rms = Math.sqrt(power/samples.length);
        peak = Math.max(.035, peak*.994, rms);
        const target = Math.min(1, Math.max(0, (rms-.004)/(peak-.004)));
        open += (target-open)*(target>open ? .48 : .23);
        mouthLevel.current = open < .025 ? 0 : open;
        current.frame = requestAnimationFrame(animate);
      };
      source.onended = () => { if (intro.current === current) stopVoice(); };
      source.start();
      animate();
    } catch {
      if (generation === voiceGeneration.current) {
        stopVoice();
        setMacroError('Could not play the built-in introduction.');
      }
    }
  };
  const lastActiveAtRef = useRef<number>(Date.now());
  const celebrateTimerRef = useRef<number | null>(null);
  const settleHappyTimerRef = useRef<number | null>(null);
  const lastSeenReplyStampRef = useRef<string>('');
  const prevRunRef = useRef<{ runId: string | null; status: string; mood: BotMood }>({
    runId: initialPet?.run?.id || null,
    status: (initialPet?.run?.status || '').toLowerCase(),
    mood: mapPetMood(initialPet),
  });

  const dragTiltWrapRef = useRef<HTMLDivElement | null>(null);
  const lastDownAtRef = useRef<number>(0);
  const pendingDragRef = useRef<{
    active: boolean;
    started: boolean;
    startX: number;
    startY: number;
  }>({ active: false, started: false, startX: 0, startY: 0 });
  const seatRatio = config.seat === 'crossed' ? 0.846 : 0.758;
  const seatRatioRef = useRef(seatRatio);
  seatRatioRef.current = seatRatio;
  const dragPhysRef = useRef({
    dragging: false,
    lastX: 0,
    targetTilt: 0,
    tilt: 0,
    rafId: 0,
    reducedMotion: false,
  });

  const markActivity = useCallback(() => {
    lastActiveAtRef.current = Date.now();
    setIsSleeping(false);
  }, []);

  useEffect(() => {
    if (!petVisible) return;
    let active = true;
    let timer: number | undefined;

    const poll = async () => {
      if (!active) return;
      if (document.hidden) {
        timer = window.setTimeout(poll, 2000);
        return;
      }
      try {
        if (!clientRef.current) {
          const conn = await detectRuntimeConnection();
          clientRef.current = new RuntimeApiClient(conn);
        }
        const status = await clientRef.current.getPetStatus();
        if (active) {
          setPet(status);
        }
      } catch {}
      if (active) {
        timer = window.setTimeout(poll, document.hidden ? 6000 : 1600);
      }
    };

    void poll();
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [petVisible]);

  useEffect(() => () => {
    if (celebrateTimerRef.current) window.clearTimeout(celebrateTimerRef.current);
    if (settleHappyTimerRef.current) window.clearTimeout(settleHappyTimerRef.current);
  }, []);

  // Track reduced motion preference for drag inertia tilt
  useEffect(() => {
    const syncReduced = () => {
      const domReduced = document.documentElement.getAttribute('data-reduced-motion') === 'true';
      const mqReduced =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      dragPhysRef.current.reducedMotion = domReduced || mqReduced;
      if (dragPhysRef.current.reducedMotion && dragTiltWrapRef.current) {
        dragPhysRef.current.tilt = 0;
        dragPhysRef.current.targetTilt = 0;
        dragTiltWrapRef.current.style.transform = 'rotate(0deg)';
      }
    };
    syncReduced();
    const obs = new MutationObserver(syncReduced);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-reduced-motion'],
    });
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    if (mq) {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', syncReduced);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(syncReduced);
      }
    }
    return () => {
      obs.disconnect();
      if (mq) {
        if (typeof mq.removeEventListener === 'function') {
          mq.removeEventListener('change', syncReduced);
        } else if (typeof mq.removeListener === 'function') {
          mq.removeListener(syncReduced);
        }
      }
    };
  }, []);

  // Pointer-drag inertia tilt physics (±8deg); completely disabled for AUTO 3D companion.
  const ensureDragLoop = useCallback(() => {
    const dp = dragPhysRef.current;
    if (dp.rafId || dp.reducedMotion || autoRef.current) return;
    let prevMs = performance.now();

    const step = (nowMs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - prevMs) / 1000));
      prevMs = nowMs;

      if (dp.reducedMotion || autoRef.current) {
        dp.tilt = 0;
        dp.targetTilt = 0;
        dp.rafId = 0;
        if (dragTiltWrapRef.current) {
          dragTiltWrapRef.current.style.transform = 'rotate(0deg)';
        }
        return;
      }

      const tiltLerp = 1 - Math.exp(-dt * 18);
      dp.tilt += (dp.targetTilt - dp.tilt) * tiltLerp;
      const decayRate = dp.dragging ? 8 : 14;
      dp.targetTilt *= Math.exp(-dt * decayRate);

      if (dragTiltWrapRef.current) {
        dragTiltWrapRef.current.style.transform = `rotate(${dp.tilt.toFixed(2)}deg)`;
      }

      if (Math.abs(dp.tilt) < 0.05 && Math.abs(dp.targetTilt) < 0.05) {
        dp.tilt = 0;
        dp.targetTilt = 0;
        dp.rafId = 0;
        if (dragTiltWrapRef.current) {
          dragTiltWrapRef.current.style.transform = 'rotate(0deg)';
        }
        return;
      }

      dp.rafId = requestAnimationFrame(step);
    };

    dp.rafId = requestAnimationFrame(step);
  }, []);

  const autoRef = useRef(auto);
  autoRef.current = auto;
  useEffect(() => {
    if (!auto) return;
    const dp = dragPhysRef.current;
    if (dp.rafId) {
      cancelAnimationFrame(dp.rafId);
      dp.rafId = 0;
    }
    dp.tilt = 0;
    dp.targetTilt = 0;
    if (dragTiltWrapRef.current) {
      dragTiltWrapRef.current.style.transform = 'rotate(0deg)';
    }
  }, [auto]);
  const saveConfigRef = useRef(saveConfig);
  saveConfigRef.current = saveConfig;
  const configPosRef = useRef(config.position);
  configPosRef.current = config.position;

  const beginNativeDrag = useCallback((clientX: number) => {
    const dp = dragPhysRef.current;
    if (dp.dragging) return;
    markActivity();
    const isAuto = autoRef.current;
    setDragging(true);
    dp.dragging = true;
    dp.lastX = clientX;
    if (isAuto) {
      dp.tilt = 0;
      dp.targetTilt = 0;
      if (dragTiltWrapRef.current) {
        dragTiltWrapRef.current.style.transform = 'rotate(0deg)';
      }
    } else if (!dp.reducedMotion) {
      dp.targetTilt = -2.4;
      ensureDragLoop();
    }
    const canvas = document.querySelector<HTMLCanvasElement>('.pet-stage canvas');
    const { anchor, headroom } = isAuto
      ? computeSeatMetrics(canvas, seatRatioRef.current)
      : { anchor: 0, headroom: 0 };
    void startPetWindowDrag(isAuto, anchor, headroom)
      .then((res) => {
        if (!isAuto) return;
        if (res?.snapped) {
          if (configPosRef.current !== 'window') saveConfigRef.current({ position: 'window' });
        } else if (configPosRef.current !== 'free') {
          saveConfigRef.current({ position: 'free' });
        }
      })
      .catch(() => setMacroError('Could not move desktop companion.'))
      .finally(() => {
        dp.dragging = false;
        dp.targetTilt = 0;
        pendingDragRef.current.active = false;
        pendingDragRef.current.started = false;
        setDragging(false);
      });
  }, [ensureDragLoop, markActivity]);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (pending.active && !pending.started && !dragPhysRef.current.dragging) {
        if ((e.buttons & 1) === 0 && isTauriEnvironment()) {
          pending.active = false;
          return;
        }
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist >= 5) {
          pending.started = true;
          beginNativeDrag(e.clientX);
        }
        return;
      }
      const dp = dragPhysRef.current;
      if (!dp.dragging || dp.reducedMotion) return;
      if (autoRef.current) {
        dp.tilt = 0;
        dp.targetTilt = 0;
        if (dragTiltWrapRef.current) {
          dragTiltWrapRef.current.style.transform = 'rotate(0deg)';
        }
        return;
      }
      const dx = e.clientX - dp.lastX;
      dp.lastX = e.clientX;
      dp.targetTilt = Math.max(-8, Math.min(8, dx * 0.65));
      ensureDragLoop();
    };
    const endDrag = () => {
      pendingDragRef.current.active = false;
      pendingDragRef.current.started = false;
      if (isTauriEnvironment()) return;
      const dp = dragPhysRef.current;
      if (!dp.dragging) return;
      dp.dragging = false;
      setDragging(false);
      dp.targetTilt = 0;
      ensureDragLoop();
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      window.removeEventListener('blur', endDrag);
      if (dragPhysRef.current.rafId) {
        cancelAnimationFrame(dragPhysRef.current.rafId);
        dragPhysRef.current.rafId = 0;
      }
    };
  }, [beginNativeDrag, ensureDragLoop]);

  const rawBackendMood = useMemo(() => mapPetMood(pet), [pet]);
  const replyStamp = pet?.latest_reply
    ? `${pet.latest_reply.conversation_id}:${pet.latest_reply.created_at}`
    : '';

  // Detect working -> completed/happy transition for 2.2s celebratory sparkle burst + happy settle
  useEffect(() => {
    const runId = pet?.run?.id || null;
    const runStatus = (pet?.run?.status || '').toLowerCase();
    const prev = prevRunRef.current;

    const wasActive =
      prev.mood === 'working' ||
      prev.mood === 'thinking' ||
      prev.mood === 'waiting' ||
      ['running', 'queued', 'retrying', 'waiting_approval', 'waiting_handover', 'waiting_choice'].includes(prev.status);
    const isCompletedNow = rawBackendMood === 'happy' || runStatus === 'completed';

    if (wasActive && isCompletedNow) {
      markActivity();
      setSettledHappyRunId(null);
      setCelebrating(true);
      if (celebrateTimerRef.current) window.clearTimeout(celebrateTimerRef.current);
      celebrateTimerRef.current = window.setTimeout(() => {
        celebrateTimerRef.current = null;
        setCelebrating(false);
      }, PET_CELEBRATE_MS);

      if (runId) {
        if (settleHappyTimerRef.current) window.clearTimeout(settleHappyTimerRef.current);
        settleHappyTimerRef.current = window.setTimeout(() => {
          settleHappyTimerRef.current = null;
          setSettledHappyRunId(runId);
        }, 5500);
      }
    } else if (runStatus === 'completed' && runId) {
      const endedAtMs = pet?.run?.ended_at ? Date.parse(pet.run.ended_at) : NaN;
      if (Number.isFinite(endedAtMs) && Date.now() - endedAtMs > 15_000) {
        setSettledHappyRunId(runId);
      } else if (settledHappyRunId !== runId && !settleHappyTimerRef.current) {
        settleHappyTimerRef.current = window.setTimeout(() => {
          settleHappyTimerRef.current = null;
          setSettledHappyRunId(runId);
        }, 5500);
      }
    } else if (
      (runStatus && runStatus !== 'completed') ||
      rawBackendMood === 'working' ||
      rawBackendMood === 'thinking' ||
      rawBackendMood === 'waiting' ||
      rawBackendMood === 'error'
    ) {
      setSettledHappyRunId(null);
      if (settleHappyTimerRef.current) {
        window.clearTimeout(settleHappyTimerRef.current);
        settleHappyTimerRef.current = null;
      }
      if (celebrateTimerRef.current) {
        window.clearTimeout(celebrateTimerRef.current);
        celebrateTimerRef.current = null;
      }
      setCelebrating(false);
    }

    if (replyStamp && replyStamp !== lastSeenReplyStampRef.current) {
      const hadPrior = lastSeenReplyStampRef.current !== '';
      lastSeenReplyStampRef.current = replyStamp;
      if (hadPrior) {
        markActivity();
      }
    }

    if (rawBackendMood !== 'idle' && rawBackendMood !== 'sleeping' && !(runStatus === 'completed' && runId === settledHappyRunId)) {
      lastActiveAtRef.current = Date.now();
      setIsSleeping(false);
    }

    prevRunRef.current = { runId, status: runStatus, mood: rawBackendMood };
  }, [pet, rawBackendMood, replyStamp, settledHappyRunId, markActivity]);

  const baseMood: BotMood = useMemo(() => {
    const runId = pet?.run?.id || null;
    const runStatus = (pet?.run?.status || '').toLowerCase();
    if (
      rawBackendMood === 'happy' &&
      runStatus === 'completed' &&
      runId &&
      settledHappyRunId === runId &&
      !celebrating
    ) {
      return 'idle';
    }
    return rawBackendMood;
  }, [pet?.run?.id, pet?.run?.status, rawBackendMood, settledHappyRunId, celebrating]);

  const ensurePetClient = useCallback(async (): Promise<RuntimeApiClient> => {
    if (!clientRef.current) {
      const conn = await detectRuntimeConnection();
      clientRef.current = new RuntimeApiClient(conn);
    }
    return clientRef.current;
  }, []);

  const triggerHandsfreeVoice = useCallback(async () => {
    if (handsfreeInFlightRef.current || speaking) { stopVoice(); return; }
    if (auto && (['waiting','working','thinking','listening'].includes(diveMood) || pet?.computer_active || ['running','queued','waiting_approval','retrying'].includes(pet?.run?.status || ''))) {
      setMacroNotice('An active task is using AUTO. Use DeepDive for a follow-up.');
      return;
    }
    const generation = ++voiceGeneration.current;
    const stale = () => generation !== voiceGeneration.current;
    handsfreeInFlightRef.current = true;
    markActivity();
    setMacroError('');
    setMacroNotice('');
    setClipOpen(false);
    setPoseDrawerOpen(false);
    setHandsfreeStage('listening');
    setHandsfreeText('Listening...');

    try {
      const client = await ensurePetClient();
      if (stale()) return;
      const capture = await startVoiceCapture();
      if (stale()) { await capture.stop(); return; }
      captureRef.current = capture;
      const startedMs = Date.now();
      let heardSpeech = false;
      let lastSpeechMs = startedMs;
      while (true) {
        await new Promise((r) => window.setTimeout(r, 140));
        if (stale()) return;
        const elapsed = Date.now() - startedMs;
        const lvl = capture.getLevel ? capture.getLevel() : 0;
        if (lvl > 0.008) {
          heardSpeech = true;
          lastSpeechMs = Date.now();
          setHandsfreeText('Hearing you...');
        }
        if (elapsed >= 9000) break;
        if (heardSpeech && elapsed >= 1500 && Date.now() - lastSpeechMs >= 1350) break;
        if (!heardSpeech && elapsed >= 5500) break;
      }
      captureRef.current = null;
      const clip = await capture.stop();
      if (stale()) return;
      const audioB64 = clip.audioBase64 || clip.wavBase64;
      if (!audioB64) {
        setHandsfreeStage('error');
        setHandsfreeText('No audio captured from microphone.');
        return;
      }

      const sttRes = await client.transcribeVoice({
        audio_base64: audioB64,
        format: clip.format || 'wav',
        hint_lang: auto ? config.language : '',
      });
      if (stale()) return;
      const transcript = String(sttRes?.transcript?.text || '').trim();
      if (!transcript) {
        setHandsfreeStage('idle');
        setHandsfreeText('');
        setMacroNotice('No speech detected.');
        return;
      }

      setHandsfreeStage('working');
      setHandsfreeText(`Heard: "${transcript}"`);

      // Resolve Mini/Spark, model, and conversation
      const botId = pet?.bot_id || 'direct_model';
      let providerId = 'gemini_studio';
      let modelId = 'gemini-4-hydrogen';

      try {
        const botsRes = await client.req<{ bots?: any[] }>('/api/bots');
        const matchedBot = (botsRes?.bots || []).find((b) => b.id === botId) || (botsRes?.bots || [])[0];
        if (matchedBot?.preferred_provider_id) providerId = matchedBot.preferred_provider_id;
        if (matchedBot?.preferred_model_id) modelId = matchedBot.preferred_model_id;
      } catch {}

      try {
        const [providersRes, modelsRes, googleAuthRes] = await Promise.all([
          client.req<{ providers?: any[] }>('/api/providers').catch(() => ({ providers: [] })),
          client.req<{ models?: any[] }>('/api/models').catch(() => ({ models: [] })),
          client.req<{ auth?: { signed_in?: boolean } }>('/api/auth/google/status').catch(() => ({
            auth: { signed_in: false },
          })),
        ]);
        const providersList = providersRes?.providers || [];
        const modelsList = modelsRes?.models || [];
        const googleSignedIn = Boolean(googleAuthRes?.auth?.signed_in);
        const isProvReady = (p: any): boolean => {
          if (!p) return false;
          if (p.id === 'gemini_studio') {
            return googleSignedIn || Boolean(p.has_key);
          }
          return Boolean(p.has_key || p.status === 'Ready' || p.status === 'Verified');
        };
        const currentProv = providersList.find((p) => p.id === providerId);
        const currentOk = currentProv
          ? isProvReady(currentProv)
          : providerId !== 'gemini_studio' || googleSignedIn;

        if (!currentOk || (modelsList.length > 0 && !modelsList.some((m) => m.id === modelId))) {
          const fallbackProv =
            providersList.find((p) => p.is_custom && isProvReady(p)) ||
            providersList.find((p) => isProvReady(p));
          if (fallbackProv) {
            providerId = fallbackProv.id;
            const matchedModel =
              modelsList.find((m) => m.provider_id === fallbackProv.id) || null;
            modelId = matchedModel?.id || fallbackProv.default_model || modelId;
          } else if (modelsList.length > 0 && !modelsList.some((m) => m.id === modelId)) {
            providerId = modelsList[0].provider_id || providerId;
            modelId = modelsList[0].id || modelId;
          }
        }
        (triggerHandsfreeRef as any).isProvReady = isProvReady;
        (triggerHandsfreeRef as any).providersList = providersList;
      } catch {}

      let convId = pet?.run?.conversation_id || pet?.latest_reply?.conversation_id || null;
      if (!convId) {
        try {
          const convList = await client.listConversations();
          if (convList?.conversations?.length > 0) {
            const firstConv = convList.conversations[0];
            convId = firstConv.id;
            const readyFn = (triggerHandsfreeRef as any).isProvReady as ((p: any) => boolean) | undefined;
            const provList = ((triggerHandsfreeRef as any).providersList as any[] | undefined) || [];
            const convProv = provList.find((p) => p.id === firstConv.provider_id);
            if (
              firstConv.provider_id &&
              firstConv.model_id &&
              (!readyFn || !convProv || readyFn(convProv))
            ) {
              providerId = firstConv.provider_id;
              modelId = firstConv.model_id;
            }
          } else {
            const created = await client.req<{ id?: string; conversation?: { id: string } }>('/api/conversations', {
              method: 'POST',
              body: JSON.stringify({
                title: 'Hands-Free Voice',
                bot_id: botId,
                provider_id: providerId,
                model_id: modelId,
              }),
            });
            convId = created?.id || created?.conversation?.id || null;
          }
        } catch {}
      }

      if (!convId) {
        throw new Error('Could not resolve an active conversation for voice run.');
      }

      if (stale()) return;
      const started = await client.startRun({
        conversation_id: convId,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'ask_every_time',
        provider_id: providerId,
        model_id: modelId,
        user_prompt: transcript,
        async_mode: true,
      });

      let replyText = '';
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => window.setTimeout(r, 250));
        if (stale()) return;
        try {
          const runRes = await client.getRun(started.run_id);
          const runObj = (runRes as any)?.run || runRes;
          const st = String(runObj?.status || '').toLowerCase();
          if (st === 'completed') {
            replyText = String(
              runObj?.assistant_message?.content ||
                runObj?.output_text ||
                runObj?.summary ||
                runObj?.partial_response ||
                '',
            ).trim();
            if (!replyText) {
              try {
                const convMsgs = await client.req<{ messages?: any[] }>(
                  `/api/conversations/${encodeURIComponent(convId)}/messages`,
                );
                const lastAssistant = [...(convMsgs?.messages || [])]
                  .reverse()
                  .find((m) => m.role === 'assistant');
                replyText = String(lastAssistant?.content || '').trim();
              } catch {
                // Ignore message fallback errors; break cleanly with any replyText already present.
              }
            }
            break;
          }
          if (st === 'failed' || st === 'canceled') {
            throw new Error(String(runObj?.error || `Voice run ${st}`));
          }
        } catch (pollErr) {
          if (pollErr instanceof Error && /Voice run/i.test(pollErr.message)) {
            throw pollErr;
          }
        }
      }

      if (stale()) return;
      if (!replyText) {
        setHandsfreeStage('idle');
        setMacroNotice('No final reply yet. Check the run in Studio.');
        return;
      }
      if (!config.quiet) {
        if (auto) speakLocal(replyText,generation);
        else {
          const result = await client.synthesizeVoice({ text: replyText, voice: 'noelle' });
          const dataUrl = result?.tts?.data_url;
          if (!stale() && dataUrl) await playVoiceDataUrl(dataUrl);
        }
      }
      if (stale()) return;

      setHandsfreeStage('happy');
      setHandsfreeText(replyText);
      try {
        const refreshed = await client.getPetStatus();
        setPet(refreshed);
      } catch {}
    } catch (err: any) {
      if (stale()) return;
      setHandsfreeStage('error');
      setHandsfreeText(err?.message || 'Hands-free voice failed');
    } finally {
      handsfreeInFlightRef.current = false;
    }
  }, [ensurePetClient, markActivity, pet, config, auto, speaking, stopVoice, diveMood]);

  triggerHandsfreeRef.current = triggerHandsfreeVoice;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    const attach = async () => {
      if (!isTauriEnvironment() && !(window as any).__TAURI_INTERNALS__) return;
      try {
        const fn = await tauriListen('pet-handsfree-trigger', () => {
          void triggerHandsfreeRef.current();
        });
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      } catch {
        // Ignore when event listener unavailable
      }
    };

    void attach();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleCaptureScreenMacro = async () => {
    markActivity();
    setPoseDrawerOpen(false);
    setMacroBusy(true);
    setMacroError('');
    setMacroNotice('');
    setHandsfreeStage('idle');
    try {
      const client = await ensurePetClient();
      const res = await client.captureScreenRegion({ x: 64, y: 64, width: 420, height: 260 });
      if (!res?.data_url) {
        throw new Error('Empty screen capture');
      }
      setMacroNotice('Captured region snapshot cleanly.');
    } catch (err: any) {
      setMacroError(err?.message || 'Screen capture failed');
    } finally {
      setMacroBusy(false);
    }
  };

  const effectiveMood: BotMood = useMemo(() => {
    if (auto && diveMood) return diveMood;
    if (handsfreeStage === 'listening') return 'listening';
    if (handsfreeStage === 'working') return 'working';
    if (handsfreeStage === 'error' || Boolean(macroError)) return 'error';
    if (handsfreeStage === 'happy') return 'happy';
    if (clipBusy || macroBusy) return 'working';
    if (clipOpen) {
      if (clipError) return 'error';
      if (clipText.trim().length > 0) return 'happy';
      return 'listening';
    }
    if (celebrating) return 'happy';
    if (auto && config.position === 'taskbar' && config.movement && baseMood === 'sleeping') return 'idle';
    if (isSleeping && baseMood === 'idle' && !(auto && config.position === 'taskbar' && config.movement)) return 'sleeping';
    return baseMood;
  }, [
    auto, diveMood, config.position, config.movement,
    handsfreeStage,
    macroError,
    clipBusy,
    macroBusy,
    clipOpen,
    clipError,
    clipText,
    celebrating,
    isSleeping,
    baseMood,
  ]);

  // Auto-transition to 'sleeping' after 45s of continuous idle
  useEffect(() => {
    const canSleep =
      !(auto && config.position === 'taskbar' && config.movement) &&
      baseMood === 'idle' &&
      !hovering &&
      !clipOpen &&
      !clipBusy &&
      !pet?.computer_active &&
      !celebrating;

    if (!canSleep) {
      if (isSleeping && baseMood !== 'sleeping') {
        setIsSleeping(false);
      }
      return;
    }

    if (isSleeping) return;

    let timer: number | undefined;
    const schedule = () => {
      const elapsed = Date.now() - lastActiveAtRef.current;
      const remaining = PET_IDLE_SLEEP_MS - elapsed;
      if (remaining <= 20) {
        setIsSleeping(true);
      } else {
        timer = window.setTimeout(schedule, Math.max(50, remaining));
      }
    };
    schedule();

    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [auto, config.position, config.movement, baseMood, hovering, clipOpen, clipBusy, pet?.computer_active, celebrating, isSleeping]);

  const avatar = useMemo(
    () => parseBotAvatar(pet?.bot_id || 'direct_model', pet?.avatar),
    [pet?.bot_id, pet?.avatar],
  );

  const showWorking = Boolean(
    pet?.run && ['running', 'queued', 'retrying', 'paused'].includes(pet.run.status),
  );
  const showReplyBubble = Boolean(
    !clipOpen && pet?.latest_reply?.preview && replyStamp && replyStamp !== dismissedStamp,
  );

  const renderedReplyHtml = useMemo(() => {
    const preview = pet?.latest_reply?.preview?.trim();
    if (!preview) return '';
    return renderSafeMarkdown(preview, false);
  }, [pet?.latest_reply?.preview]);

  const renderedClipboardHtml = useMemo(() => {
    if (!clipOpen) return '';
    const mdReply = clipError
      ? `Clipboard read unavailable: ${clipError}`
      : buildClipboardMicroReply(clipText, clipMode);
    return renderSafeMarkdown(mdReply, false);
  }, [clipOpen, clipError, clipText, clipMode]);

  const handleOpenChat = async () => {
    markActivity();
    setPoseDrawerOpen(false);
    const convId = pet?.run?.conversation_id || pet?.latest_reply?.conversation_id || null;
    await openMainWindowFromPet(convId);
  };

  const handleHidePet = async (e: React.MouseEvent) => {
    stopVoice();
    setPoseDrawerOpen(false);
    e.stopPropagation();
    await setPetWindowVisible(false);
  };

  const handleDismissBubble = (e: React.MouseEvent) => {
    e.stopPropagation();
    markActivity();
    if (replyStamp) {
      setDismissedStamp(replyStamp);
    }
  };

  const handleAnalyzeClipboardClick = async (modeOverride?: ClipboardMode) => {
    markActivity();
    setPoseDrawerOpen(false);
    if (modeOverride) {
      setClipMode(modeOverride);
    }
    setClipOpen(true);
    setClipBusy(true);
    setClipError('');
    try {
      if (!clientRef.current) {
        const conn = await detectRuntimeConnection();
        clientRef.current = new RuntimeApiClient(conn);
      }
      const res = await clientRef.current.readClipboard(true);
      setClipText(res.text || '');
    } catch (err: any) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          const fallback = await navigator.clipboard.readText();
          setClipText(redactClipboardFallback(fallback || ''));
          setClipBusy(false);
          return;
        }
      } catch {}
      setClipError(err?.message || 'Permission denied');
    } finally {
      setClipBusy(false);
    }
  };

  const startDragInteraction = (
    clientX: number,
    clientY: number,
    target: EventTarget | null,
    button: number,
    preventDefault?: () => void,
  ) => {
    if (button !== 0 || dragPhysRef.current.dragging) return;
    if ((target as HTMLElement | null)?.closest('button, a')) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastDownAtRef.current < 32) return;
    lastDownAtRef.current = now;
    preventDefault?.();
    markActivity();
    // Require >= 5px drag movement before switching position or starting native drag.
    pendingDragRef.current = {
      active: true,
      started: false,
      startX: clientX,
      startY: clientY,
    };
  };

  const handleDragMouseDown = (e: React.MouseEvent) => {
    startDragInteraction(e.clientX, e.clientY, e.target, e.button, () => e.preventDefault());
  };

  const handleDragPointerDown = (e: React.PointerEvent) => {
    // Do not capture the pointer on the WebView before native window movement.
    startDragInteraction(e.clientX, e.clientY, e.target, e.button);
  };

  const statusLabel = getPetStatusLabel(effectiveMood, celebrating, pet?.computer_active);
  const workingText = pet?.computer_active
    ? 'Controlling real Windows desktop...'
    : pet?.run?.status === 'queued'
      ? 'Queued in Studio...'
      : pet?.run?.status === 'retrying'
        ? 'Retrying current step...'
        : 'Executing current task...';
  const surface = useCompanionSurface(
    auto,
    config,
    dragging,
    !hovering && effectiveMood === 'idle' && !speaking,
    petVisible,
    seatRatio,
  );
  const bubbleVisible =
    clipOpen ||
    handsfreeStage !== 'idle' ||
    Boolean(macroError) ||
    Boolean(macroNotice) ||
    showWorking ||
    showReplyBubble;
  useEffect(() => {
    if (!petVisible || surface.hidden) {
      stopVoice();
      setPoseDrawerOpen(false);
    }
  }, [petVisible, surface.hidden, stopVoice]);
  useEffect(() => {
    if (!auto || bubbleVisible) setPoseDrawerOpen(false);
  }, [auto, bubbleVisible]);
  useEffect(() => {
    if (!poseDrawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPoseDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [poseDrawerOpen]);
  const poseDrawerItems = useMemo(() => getAutoPoseDrawerItems(), []);
  const avatarNode = (
    <GeminiBot3D shape={avatar.shape} finish={avatar.finish} mood={effectiveMood}
      size={104} interactive celebrating={celebrating} label={pet?.bot_name || 'Gemini'} />
  );
  return (
    <div
      className={auto ? 'pet-stage auto-stage' : 'pet-stage'}
      style={auto && surface.hidden ? { visibility: 'hidden' } : undefined}
      data-testid="pet-companion-stage"
      data-mood={effectiveMood}
      data-controls={(hovering && !dragging) || macroBusy || speaking || handsfreeStage==='listening' || poseDrawerOpen ? 'shown' : 'hidden'}
      data-celebrating={celebrating ? 'true' : 'false'}
      onMouseEnter={() => {
        clearTimeout(leaveTimer.current);
        setHovering(true);
        markActivity();
      }}
      onMouseLeave={() => {
        clearTimeout(leaveTimer.current);
        leaveTimer.current = window.setTimeout(() => setHovering(false), auto ? 750 : 0);
      }}
      onPointerDown={handleDragPointerDown}
      onMouseDown={handleDragMouseDown}
    >
      {!clipOpen && !showWorking && !showReplyBubble && (
        <div
          className={`pet-status-pill ${celebrating ? 'celebrating' : effectiveMood}`}
          data-testid="pet-status-pill"
        >
          <span className={`pet-status-dot ${celebrating ? 'celebrating' : effectiveMood}`} />
          <span>{statusLabel}</span>
        </div>
      )}

      {clipOpen && (
        <div className="pet-bubble pet-clipboard-bubble" data-testid="pet-clipboard-bubble">
          <div className="pet-bubble-header" onMouseDown={handleDragMouseDown}>
            <span className="pet-bubble-title">
              <ClipboardCheck size={11} />
              <span className="pet-bubble-title-text">
                <span className="pet-bubble-title-name">Clipboard Pet</span>
              </span>
            </span>
            <button
              type="button"
              className="pet-mini-icon-btn"
              aria-label="Close clipboard micro-reply"
              data-testid="pet-clipboard-close-btn"
              onClick={() => {
                markActivity();
                setClipOpen(false);
              }}
            >
              <X size={11} />
            </button>
          </div>

          <div className="pet-clip-modes" role="group" aria-label="Clipboard analysis mode">
            {(['explain', 'translate', 'fix'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`pet-clip-mode-btn ${clipMode === m ? 'active' : ''}`}
                data-testid={`pet-clip-mode-${m}`}
                onClick={() => {
                  markActivity();
                  setClipMode(m);
                }}
              >
                {m === 'explain' ? 'Explain' : m === 'translate' ? 'Translate' : 'Fix'}
              </button>
            ))}
          </div>

          {clipBusy ? (
            <div className="pet-bubble-body">Reading clipboard securely...</div>
          ) : (
            <div
              className="pet-bubble-body pet-bubble-markdown reading-prose"
              data-testid="pet-clipboard-reply"
              dangerouslySetInnerHTML={{ __html: renderedClipboardHtml }}
            />
          )}
        </div>
      )}

      {!clipOpen && (handsfreeStage !== 'idle' || macroError || macroNotice) && (
        <div
          className={`pet-bubble ${handsfreeStage === 'error' || macroError ? 'error' : handsfreeStage === 'working' ? 'working' : 'completed'}`}
          data-testid="pet-macro-status-bubble"
        >
          <div className="pet-bubble-header" onMouseDown={handleDragMouseDown}>
            <span className="pet-bubble-title">
              <Mic size={11} />
              <span className="pet-bubble-title-text">
                <span className="pet-bubble-title-name">
                  {macroError
                    ? 'Macro Error'
                    : handsfreeStage === 'listening'
                      ? 'Listening...'
                      : handsfreeStage === 'working'
                        ? 'Thinking...'
                        : handsfreeStage === 'error'
                          ? 'Voice Error'
                          : 'Companion'}
                </span>
              </span>
            </span>
            <button
              type="button"
              className="pet-mini-icon-btn"
              aria-label="Dismiss companion notice"
              onClick={() => {
                  stopVoice();
                setHandsfreeText('');
                setMacroError('');
                setMacroNotice('');
              }}
            >
              <X size={11} />
            </button>
          </div>
          <div className="pet-bubble-body">
            {macroError || handsfreeText || macroNotice}
          </div>
        </div>
      )}

      {!clipOpen && !macroError && handsfreeStage === 'idle' && (showWorking || showReplyBubble) && (
        <div
          className={`pet-bubble ${showWorking ? 'working' : 'completed'}`}
          data-testid="pet-speech-bubble"
        >
          <div className="pet-bubble-header" onMouseDown={handleDragMouseDown} title="Drag to move pet">
            <span
              className="pet-bubble-title"
              title={showWorking ? `${pet?.bot_name || 'Gemini'} is working` : `${pet?.bot_name || 'Gemini'} replied`}
            >
              {showWorking ? <Mic size={11} /> : <CheckCircle2 size={11} />}
              <span className="pet-bubble-title-text">
                <span className="pet-bubble-title-name">{pet?.bot_name || 'Gemini'}</span>
                <span className="pet-bubble-title-verb">{showWorking ? ' is working' : ' replied'}</span>
              </span>
            </span>
            {!showWorking && (
              <button
                type="button"
                className="pet-mini-icon-btn"
                aria-label="Dismiss reply bubble"
                onClick={handleDismissBubble}
              >
                <X size={11} />
              </button>
            )}
          </div>
          {showWorking ? (
            <div className="pet-bubble-body">{workingText}</div>
          ) : (
            <div
              className="pet-bubble-body pet-bubble-markdown reading-prose"
              dangerouslySetInnerHTML={{ __html: renderedReplyHtml }}
            />
          )}
          <div className="pet-bubble-actions">
            <button type="button" className="pet-bubble-open-btn" onClick={handleOpenChat}>
              <ExternalLink size={10} /> Open Chat
            </button>
          </div>
        </div>
      )}

      <div
        className="pet-character-wrap"
        onWheel={auto ? e => {
          e.stopPropagation();
          const step = e.deltaY < 0 ? 16 : -16;
          saveConfig({size:characterSize(readCharacter().size+step)});
        } : undefined}
        onMouseDown={handleDragMouseDown}
        onClick={markActivity}
        title="Drag to move Gemini companion anywhere on your desktop"
      >
        {celebrating && (
          <div className="pet-celebrate-burst" data-testid="pet-celebrate-burst" aria-hidden="true">
            <span className="pet-celebrate-spark s1" />
            <span className="pet-celebrate-spark s2" />
            <span className="pet-celebrate-spark s3" />
            <span className="pet-celebrate-spark s4" />
          </div>
        )}
        <div className={auto ? 'auto-body' : `pet-float-motion ${effectiveMood}`}>
          <div
            ref={dragTiltWrapRef}
            className="pet-drag-tilt"
            style={auto ? { transform: 'rotate(0deg)' } : undefined}
          >
            {auto ? <React.Suspense fallback={<span role="status">Loading AUTO…</span>}>
              {hasBeenShown && (
                <AutoCharacter
                  key={config.model + config.revision}
                  config={config}
                  mood={effectiveMood}
                  celebrating={celebrating}
                  dragging={dragging}
                  speaking={speaking}
                  viseme={viseme}
                  mouthLevel={mouthLevel}
                  seated={surface.seated}
                  walking={surface.walking}
                  walkDir={surface.walkDir}
                  hidden={!petVisible || surface.hidden}
                  reply={pet?.latest_reply?.preview || ''}
                  resetViewNonce={config.resetViewNonce}
                  fallback={avatarNode}
                />
              )}
            </React.Suspense> : avatarNode}
          </div>
        </div>
      </div>

      {auto && poseDrawerOpen && (
        <div
          className="auto-pose-drawer"
          role="dialog"
          aria-label="AUTO anime poses"
          data-testid="auto-pose-drawer"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
        >
          <div className="auto-pose-drawer-head">
            <span className="auto-pose-drawer-title">
              <Sparkles size={11} /> Poses
            </span>
            <button
              type="button"
              className="pet-mini-icon-btn"
              aria-label="Close pose drawer"
              onClick={() => setPoseDrawerOpen(false)}
            >
              <X size={11} />
            </button>
          </div>
          <div className="auto-pose-drawer-grid">
            {poseDrawerItems.map((pose) => {
              const active = config.previewClip === pose.id;
              const shortLabel = AUTO_POSE_SHORT_LABELS[pose.id] ?? pose.label;
              return (
                <button
                  key={pose.id}
                  type="button"
                  className={`auto-pose-chip ${active ? 'active' : ''}`}
                  data-testid={`auto-pose-chip-${pose.id}`}
                  title={pose.label}
                  onClick={() => {
                    markActivity();
                    saveConfig({ previewClip: pose.id, previewNonce: Date.now() });
                  }}
                >
                  {shortLabel}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="pet-quick-macros" data-testid="pet-quick-macros">
        <button
          type="button"
          className="pet-macro-btn"
          data-testid="pet-macro-snip"
          disabled={macroBusy}
          onClick={() => void handleCaptureScreenMacro()}
          title="Capture Screen Region"
        >
          <Camera size={11} /> Capture
        </button>
        <button
          type="button"
          className="pet-macro-btn"
          data-testid="pet-macro-clipboard"
          onClick={() => void handleAnalyzeClipboardClick()}
          title="Analyze Clipboard"
        >
          <ClipboardCheck size={11} /> Clipboard
        </button>
        <button
          type="button"
          className="pet-macro-btn"
          data-testid="pet-macro-voice"
          onClick={() => void triggerHandsfreeVoice()}
          title="Hands-Free Voice (Ctrl+Shift+Space)"
        >
          <Mic size={11} /> {speaking || handsfreeStage==='listening' ? 'Mute' : 'Voice'}
        </button>
        {auto && <button type="button" className="pet-macro-btn"
          disabled={!intro.current && (speaking || !!diveMood || !!pet?.computer_active || handsfreeStage==='listening' || handsfreeStage==='working')}
          onClick={() => void playIntroduction()}>{intro.current ? 'Stop intro' : 'Hear AUTO'}</button>}
        {auto && (
          <button
            type="button"
            className={`pet-macro-btn ${poseDrawerOpen ? 'active' : ''}`}
            data-testid="pet-macro-poses"
            aria-expanded={poseDrawerOpen}
            onClick={() => {
              markActivity();
              setClipOpen(false);
              setPoseDrawerOpen((prev) => !prev);
            }}
            title="Anime poses"
          >
            <Sparkles size={11} /> Poses
          </button>
        )}
        {auto && (
          <button
            type="button"
            className="pet-macro-btn"
            data-testid="pet-macro-center"
            onClick={() => {
              markActivity();
              saveConfig({ resetViewNonce: Date.now() });
            }}
            title="Center view"
          >
            <RotateCcw size={11} /> Center
          </button>
        )}
        <button
          type="button"
          className="pet-macro-btn"
          data-testid="pet-macro-studio"
          onClick={() => void handleOpenChat()}
          title="Open Main Studio"
        >
          <ExternalLink size={11} /> Studio
        </button>
      </div>

      <div className={`pet-dock-bar ${hovering || !showReplyBubble ? 'visible' : ''}`}>
        <span
          className="pet-drag-grip"
          onMouseDown={handleDragMouseDown}
          title="Drag desktop companion"
          aria-label="Drag desktop companion"
        >
          <GripHorizontal size={12} />
        </span>
        <button
          type="button"
          className="pet-dock-btn"
          data-testid="pet-analyze-clipboard-btn"
          onClick={() => void handleAnalyzeClipboardClick()}
          title="Analyze Clipboard (Explain | Translate | Fix)"
        >
          <ClipboardCheck size={11} /> Analyze Clipboard
        </button>
        <button
          type="button"
          className="pet-dock-btn pet-dock-studio-btn"
          data-testid="pet-open-studio-btn"
          onClick={handleOpenChat}
          title={pet?.bot_name ? `Open Gemini Minis Studio (${pet.bot_name})` : 'Open Gemini Minis Studio'}
        >
          <span
            className={`pet-status-dot ${celebrating ? 'celebrating' : effectiveMood}`}
            aria-hidden="true"
          />
          <span className="pet-dock-bot-name">{auto ? 'AUTO' : pet?.bot_name || 'Spark'}</span>
        </button>
        <button
          type="button"
          className="pet-dock-btn muted"
          data-testid="pet-hide-btn"
          onClick={handleHidePet}
          title="Hide desktop companion"
        >
          <EyeOff size={11} />
        </button>
      </div>
    </div>
  );
};

import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, GripVertical, Mic, MicOff, RotateCcw, Square, X } from 'lucide-react';
import { closeSkydiveWindow, detectRuntimeConnection, isTauriEnvironment, RuntimeApiClient } from '../lib/runtime';
import { useI18n } from '../lib/i18n';
import {
  activePhase,
  canSubmit,
  isFreshClickPulse,
  isNoiseTranscript,
  resolveOrbState,
  resolveOrbStatusLabel,
  reviewSpeech,
  sanitizeDeepDiveDisplayText,
  type DeepDiveAnnotation,
  type DiveState,
} from '../lib/deepDive';
import { startLiveVadCapture, type LiveVadController } from '../lib/voiceRecorder';
import { SkydiveEmblem } from './SkydiveEmblem';
import '../styles/deepDive.css';

const labels: Record<string, string[]> = {
  ready: ['Ready', 'Tayyor', 'Готово'],
  idle: ['Ready', 'Tayyor', 'Готово'],
  thinking: ['Checking…', 'Tekshiryapman…', 'Проверяю…'],
  model: ['Checking…', 'Tekshiryapman…', 'Проверяю…'],
  executing: ['Acting…', 'Bajaryapman…', 'Выполняю…'],
  action: ['Acting…', 'Bajaryapman…', 'Выполняю…'],
  stopped: ['Stopped', 'To‘xtatildi', 'Остановлено'],
  approval: ['Review action', 'Amalni tekshiring', 'Проверьте действие'],
  done: ['Ready', 'Tayyor', 'Готово'],
  verified: ['Result verified', 'Natija tekshirildi', 'Результат проверен'],
  check: ['Check the result', 'Natijani tekshiring', 'Проверьте результат'],
  listening: ['Listening', 'Tinglayapman', 'Слушаю'],
  connecting: ['Connecting…', 'Ulanyapman…', 'Подключение…'],
  audio: ['Transcribing…', 'Nutqni o‘qiyapman…', 'Распознаю…'],
  error: ['Attention', 'Diqqat', 'Внимание'],
  stop: ['Stop', 'To‘xtatish', 'Стоп'],
  close: ['Close', 'Yopish', 'Закрыть'],
  cancel: ['Cancel', 'Bekor qilish', 'Отмена'],
  login_401: ['401 · Sign in to Gemini Minis first.', '401 · Avval Gemini Minis hisobiga kiring.', '401 · Войдите в Gemini Minis.'],
  limit_429: ['429 · Limit reached. Try again later.', '429 · Limit tugadi. Keyinroq urinib ko‘ring.', '429 · Лимит исчерпан. Повторите позже.'],
  deepdive_limit: [
    'Daily DeepDive limit reached (10 min/day on Free). Upgrade your plan or try tomorrow.',
    'Bugungi DeepDive limiti tugadi (Tekin tarifda kuniga 10 daqiqa). Tarifni oshiring yoki ertaga urining.',
    'Дневной лимит DeepDive исчерпан (10 мин/день на Free). Обновите тариф или попробуйте завтра.',
  ],
  target_changed: ['Target changed. Select it again.', 'Nishon o‘zgardi. Qayta tanlang.', 'Цель изменилась. Выберите снова.'],
  handover: ['Select an isolated browser. Handle login and CAPTCHA yourself.', 'Ajratilgan brauzerni tanlang. Login va CAPTCHA’ni o‘zingiz bajaring.', 'Выберите отдельный браузер. Вход и CAPTCHA вручную.'],
  clarify: ['Please specify the action and target.', 'Amal va nishonni aniqlashtiring.', 'Уточните действие и цель.'],
  unverified: ['Result not confirmed. Check before retrying.', 'Natija tasdiqlanmadi. Takrorlashdan oldin tekshiring.', 'Результат не подтверждён. Проверьте перед повтором.'],
  cancelled: ['Cancelled', 'Bekor qilindi', 'Отменено'],
  review: ['Check the transcript. Send only if you addressed DeepDive.', 'Matnni tekshiring. Faqat DeepDive’ga aytgan bo‘lsangiz yuboring.', 'Проверьте текст. Отправьте только свою команду для DeepDive.'],
  continue: ['Finish the sentence or add detail.', 'Gapni tugating yoki aniqlashtiring.', 'Закончите фразу или уточните.'],
  repeat: ['Unclear audio. Repeat one voice at a time.', 'Ovoz noaniq. Bittadan gapiring.', 'Неясная речь. Говорите по одному.'],
  mic: ['Voice mode', 'Ovozli rejim', 'Голосовой режим'],
  mute: ['Mute mic', 'Mikrofonni o‘chirish', 'Выключить микрофон'],
  unmute: ['Unmute mic', 'Mikrofonni yoqish', 'Включить микрофон'],
  clear_memory: ['Clear memory', 'Xotirani tozalash', 'Очистить память'],
  permission: ['Check microphone access.', 'Mikrofon ruxsatini tekshiring.', 'Проверьте доступ к микрофону.'],
  off: ['No window shared', 'Oyna ulashilmagan', 'Без доступа к окну'],
  browser: ['New isolated browser', 'Yangi ajratilgan brauzer', 'Новый отдельный браузер'],
  share: ['Share control labels for this turn', 'Oyna elementlari nomlarini ulashish', 'Передать названия элементов окна'],
  input: ['Ask or give an instruction', 'Savol yoki ko‘rsatma yozing', 'Вопрос или поручение'],
  yes: ['Approve once', 'Bir marta tasdiqlash', 'Подтвердить один раз'],
  send: ['Send', 'Yuborish', 'Отправить'],
  finish: ['Finish recording', 'Yozishni tugatish', 'Завершить запись'],
  budget: ['Session budget reached.', 'Sessiya limiti tugadi.', 'Лимит сессии исчерпан.'],
  limits: ['AI / voice', 'AI / ovoz', 'AI / голос'],
};

export type VoiceTurnOutcome =
  | { kind: 'submitted'; state: DiveState }
  | { kind: 'noise' }
  | { kind: 'fatal'; reason: string }
  | { kind: 'error'; reason: string };

const isFatalVoiceReason = (reason?: string): boolean =>
  reason === 'login_401' ||
  reason === 'limit_429' ||
  reason === 'deepdive_limit' ||
  reason === 'budget' ||
  reason === 'permission';

export async function runDeepDiveVoiceTurn(params: {
  client: RuntimeApiClient;
  id: string;
  lang: string;
  wavBase64: string;
  hwnd: number;
  profile: string;
  signal?: AbortSignal;
  onAudioCount?: () => void;
  onSubmitting?: () => void;
  onRefreshState?: (state: DiveState) => void;
  isCurrent?: () => boolean;
}): Promise<VoiceTurnOutcome> {
  const {
    client,
    id,
    lang,
    wavBase64,
    hwnd,
    profile,
    signal,
    onAudioCount,
    onSubmitting,
    onRefreshState,
    isCurrent,
  } = params;
  let activeId = id;
  let refreshedStale = false;

  const refreshTurnId = async (): Promise<string | null> => {
    if (refreshedStale) return null;
    refreshedStale = true;
    const status = await client.deepDive('status', {}, signal);
    if (isCurrent && !isCurrent()) return null;
    if (status?.id) {
      activeId = status.id;
      onRefreshState?.(status);
      return status.id;
    }
    return null;
  };

  let res = await client.deepDive('audio', { id: activeId, lang, audio: wavBase64 }, signal);
  if (isCurrent && !isCurrent()) return { kind: 'noise' };
  if (res.reason === 'stale') {
    const freshId = await refreshTurnId();
    if (isCurrent && !isCurrent()) return { kind: 'noise' };
    if (freshId) {
      res = await client.deepDive('audio', { id: freshId, lang, audio: wavBase64 }, signal);
      if (isCurrent && !isCurrent()) return { kind: 'noise' };
    }
  }
  if (res.text) {
    onAudioCount?.();
  }
  if (
    res.reason === 'login_401' ||
    res.reason === 'limit_429' ||
    res.reason === 'deepdive_limit' ||
    res.reason === 'budget'
  ) {
    return { kind: 'fatal', reason: res.reason };
  }
  if (res.reason === 'stale') {
    return { kind: 'error', reason: 'stale' };
  }
  const cleanText = (res.text || '').trim();
  if (!cleanText || isNoiseTranscript(cleanText)) {
    return { kind: 'noise' };
  }
  onSubmitting?.();
  let started = await client.deepDive(
    'start',
    {
      id: activeId,
      text: cleanText,
      source: 'voice_auto',
      hwnd,
      profile,
    },
    signal,
  );
  if (isCurrent && !isCurrent()) return { kind: 'noise' };
  if (!started.id && started.reason === 'stale') {
    const freshId = await refreshTurnId();
    if (isCurrent && !isCurrent()) return { kind: 'noise' };
    if (freshId) {
      started = await client.deepDive(
        'start',
        {
          id: freshId,
          text: cleanText,
          source: 'voice_auto',
          hwnd,
          profile,
        },
        signal,
      );
      if (isCurrent && !isCurrent()) return { kind: 'noise' };
    }
  }
  if (!started.id) {
    const reason = started.reason || 'unverified';
    if (
      reason === 'login_401' ||
      reason === 'limit_429' ||
      reason === 'deepdive_limit' ||
      reason === 'budget'
    ) {
      return { kind: 'fatal', reason };
    }
    return { kind: 'error', reason };
  }
  return { kind: 'submitted', state: started };
}

type Props = {
  client?: RuntimeApiClient | null;
  onClose?: () => void;
  initialState?: DiveState;
  initialExpanded?: boolean;
  initialHint?: string;
};

export function DeepDiveWindow({
  client: given,
  onClose,
  initialState,
  initialExpanded,
  initialHint = '',
}: Props) {
  const { locale } = useI18n();
  const tr = (key: string) => labels[key]?.[locale === 'uz' ? 1 : locale === 'ru' ? 2 : 0] || '';
  const [client, setClient] = useState(given);
  const [state, setState] = useState<DiveState>(initialState ?? { phase: 'connecting', id: '' });
  const [draft, setDraft] = useState('');
  const [voice, setVoice] = useState('');
  const [micMuted, setMicMuted] = useState(false);
  const [micGeneration, setMicGeneration] = useState(0);
  const [review, setReview] = useState('');
  const [hint, setHint] = useState(initialHint);
  const [visible, setVisible] = useState(!isTauriEnvironment() || !!onClose || !!initialState);
  const [sending, setSending] = useState(false);
  const [expanded, expand] = useState(initialExpanded ?? !isTauriEnvironment());
  const [location, relocate] = useState(0);
  const [mark, setMark] = useState<{ xy: [number, number]; physical: boolean } | null>(null);
  const [pulseClock, setPulseClock] = useState(() => Date.now());

  const input = useRef<HTMLInputElement>(null);
  const epoch = useRef(0);
  const micEpoch = useRef(0);
  const mic = useRef<LiveVadController | null>(null);
  const micStarting = useRef(false);
  const trackRetryTimer = useRef<number | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const audio = useRef<AbortController | null>(null);
  const down = useRef<[number, number]>([0, 0]);
  const micMutedRef = useRef(false);
  const clientRef = useRef(client);
  const visibleRef = useRef(visible);
  const stateIdRef = useRef(state.id);
  const sendingRef = useRef(sending);
  const voiceRef = useRef(voice);
  const fatalRef = useRef(false);
  const busy = activePhase(state.phase);
  const busyRef = useRef(busy);
  const fatal = isFatalVoiceReason(hint) || isFatalVoiceReason(state.reason);

  clientRef.current = client;
  visibleRef.current = visible;
  stateIdRef.current = state.id;
  micMutedRef.current = micMuted;
  sendingRef.current = sending;
  voiceRef.current = voice;
  busyRef.current = busy;
  fatalRef.current = fatal;

  const setMicMutedSync = (next: boolean) => {
    micMutedRef.current = next;
    setMicMuted(next);
  };

  const stopMic = () => {
    micEpoch.current++;
    micStarting.current = false;
    window.clearTimeout(timer.current);
    window.clearTimeout(trackRetryTimer.current);
    audio.current?.abort();
    audio.current = null;
    const current = mic.current;
    mic.current = null;
    void current?.stop();
    voiceRef.current = '';
    setVoice('');
  };

  const reset = () => {
    epoch.current++;
    setMicMutedSync(false);
    expand(initialExpanded ?? !isTauriEnvironment());
    setMark(null);
    stopMic();
    setReview('');
    setHint('');
    setDraft('');
    setSending(false);
    setState({ phase: 'connecting', id: '' });
  };

  useEffect(() => {
    if (given) {
      setClient(given);
      return;
    }
    let live = true;
    detectRuntimeConnection()
      .then((conn) => {
        if (live) setClient(new RuntimeApiClient(conn));
      })
      .catch(() => {
        if (live) setHint('unverified');
      });
    return () => {
      live = false;
    };
  }, [given]);

  useEffect(() => {
    if (!isTauriEnvironment() || onClose) return;
    let live = true;
    const setup = async () => {
      const [{ getCurrentWindow }, { listen }] = await Promise.all([
        import('@tauri-apps/api/window'),
        import('@tauri-apps/api/event'),
      ]);
      const a = await listen<{ visible: boolean }>('skydive-window-visibility', (e) => {
        if (live) setVisible(e.payload.visible);
      });
      const b = await listen<string>('deepdive-draft', (e) => {
        if (live) {
          expand(true);
          setDraft(e.payload);
        }
      });
      const shown = await getCurrentWindow().isVisible();
      if (live) setVisible(shown);
      return () => {
        a();
        b();
      };
    };
    const result = setup().catch(() => {
      if (live) setHint('unverified');
    });
    return () => {
      live = false;
      void result.then((remove) => remove?.());
    };
  }, [onClose]);

  useEffect(() => {
    if (!visible || !client) return;
    let live = true;
    const tag = ++epoch.current;
    void client
      .deepDive('status')
      .then((r) => {
        if (live && tag === epoch.current) setState(r);
      })
      .catch(() => {
        if (live && tag === epoch.current) setHint('unverified');
      });
    return () => {
      live = false;
      reset();
      void client.deepDive('close').catch(() => {});
    };
  }, [visible, client]);

  useEffect(() => {
    if (sending || !visible || !client || !['thinking', 'executing'].includes(state.phase)) return;
    let live = true;
    const tag = epoch.current;
    let poll = 0;
    const read = async () => {
      try {
        const r = await client.deepDive('status');
        if (live && tag === epoch.current) {
          setState(r);
          poll = window.setTimeout(read, 120);
        }
      } catch {
        if (live && tag === epoch.current) {
          setHint('unverified');
          poll = window.setTimeout(read, 800);
        }
      }
    };
    poll = window.setTimeout(read, 70);
    return () => {
      live = false;
      window.clearTimeout(poll);
    };
  }, [state.phase, state.id, visible, client, sending]);

  // Schedule a single redraw right after a confirmed click_at_ms pulse window expires
  // so the top orb un-parks cleanly and the pulse never replays.
  useEffect(() => {
    const clickAt = state.click_at_ms;
    if (typeof clickAt !== 'number' || clickAt <= 0) return;
    const remaining = 650 - (Date.now() - clickAt);
    if (remaining <= 0) return;
    setPulseClock(Date.now());
    const id = window.setTimeout(() => setPulseClock(Date.now()), remaining + 20);
    return () => window.clearTimeout(id);
  }, [state.click_at_ms]);

  const close = async () => {
    reset();
    if (isTauriEnvironment() && !onClose) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('deepdive_surface', {
          expanded: false,
          text: '',
          point: null,
          physical: false,
          follow: false,
          pulse: false,
          park_orb: false,
          has_approval: false,
          annotation: null,
          annotations: null,
          orb_state: 'idle',
          click_at_ms: null,
          action_seq: null,
          id: null,
          region: null,
          status_label: null,
        });
      } catch {
        // closeSkydiveWindow below also clears overlay state
      }
    }
    if (onClose) onClose();
    else await closeSkydiveWindow();
  };

  const pauseWarmMic = () => {
    window.clearTimeout(timer.current);
    mic.current?.setPaused(true);
    voiceRef.current = '';
    setVoice('');
  };

  const command = async (op: string) => {
    if (!client || (!state.id && op !== 'stop')) return;
    if (sending && op !== 'stop') return;
    const tag = ++epoch.current;
    if (op === 'stop') {
      audio.current?.abort();
      audio.current = null;
    }
    pauseWarmMic();
    setSending(true);
    setHint('');
    if (op === 'approve') {
      setMark(state.ink ? { xy: state.ink, physical: true } : null);
      expand(false);
    }
    if (op === 'stop') {
      setMark(null);
      setDraft('');
      setReview('');
      expand(false);
      setState((prev) => ({
        ...prev,
        answer: '',
        annotation: null,
        annotations: [],
        ink: undefined,
        ai_cursor: null,
        click_at_ms: undefined,
        reason: '',
        proposal: undefined,
        phase: 'stopped',
        orb_state: 'idle',
        status_label: null,
      }));
    }
    if (op === 'start') {
      setMark(null);
      expand(false);
      setState({
        ...state,
        answer: '',
        annotation: null,
        annotations: [],
        ink: undefined,
        ai_cursor: null,
        click_at_ms: undefined,
        reason: '',
        proposal: undefined,
        phase: 'thinking',
        orb_state: 'model',
        status_label: 'Thinking',
      });
    }
    try {
      const payload = {
        id: state.id,
        text: draft,
        source: review ? 'voice_reviewed' : 'typed',
        hwnd: 0,
        profile: '',
      };
      const r = await client.deepDive(op, payload);
      if (epoch.current !== tag) return;
      if (!r.id) {
        setHint(r.reason || 'unverified');
        const status = await client.deepDive('status');
        if (tag === epoch.current) setState(status);
        return;
      }
      if (op === 'start') {
        setDraft('');
        setReview('');
      }
      setState(r);
    } catch {
      if (epoch.current === tag) setHint('unverified');
    } finally {
      if (epoch.current === tag) setSending(false);
    }
  };

  const clearMemory = async () => {
    if (!client || !state.id || sending) return;
    const tag = epoch.current;
    try {
      const r = await client.deepDive('clear_context', { id: state.id });
      if (tag !== epoch.current) return;
      if (r?.id) setState(r);
      else setState((prev) => ({ ...prev, memory_count: 0 }));
    } catch {
      if (tag === epoch.current) setHint('unverified');
    }
  };

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.repeat && visible && !document.querySelector('[role=listbox]')) {
        e.preventDefault();
        void command('stop');
      }
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  });

  const scheduleMicRestart = () => {
    window.clearTimeout(trackRetryTimer.current);
    trackRetryTimer.current = window.setTimeout(() => {
      if (visibleRef.current && clientRef.current && stateIdRef.current && !micMutedRef.current && !fatalRef.current) {
        setMicGeneration((n) => n + 1);
      }
    }, 450);
  };

  const startWarmMic = async () => {
    const activeClient = clientRef.current;
    const activeId = stateIdRef.current;
    if (!activeClient || !visibleRef.current || !activeId || micMutedRef.current || fatalRef.current) return;
    if (mic.current || micStarting.current) return;
    micStarting.current = true;
    const myMicEpoch = ++micEpoch.current;
    const canListenNow = !busyRef.current && !sendingRef.current && voiceRef.current !== 'audio';
    if (canListenNow) {
      voiceRef.current = 'listening';
      setVoice('listening');
    }
    const stopWithFatal = (why: string) => {
      if (myMicEpoch === micEpoch.current) {
        stopMic();
        setHint(why);
      }
    };
    try {
      const ctrl = await startLiveVadCapture({
        oneTurn: false,
        onError: () => {
          if (myMicEpoch === micEpoch.current) {
            setHint('repeat');
          }
        },
        onTrackEnded: () => {
          if (myMicEpoch !== micEpoch.current) return;
          mic.current = null;
          voiceRef.current = '';
          setVoice('');
          if (!micMutedRef.current && visibleRef.current && !fatalRef.current) {
            scheduleMicRestart();
          }
        },
        onSpeechCommit: async (clip) => {
          if (
            myMicEpoch !== micEpoch.current ||
            micMutedRef.current ||
            !visibleRef.current ||
            busyRef.current ||
            sendingRef.current ||
            fatalRef.current
          ) {
            return;
          }
          const capture = mic.current;
          // Keep MediaStream/AudioContext warm: pause instead of closing on turn submit.
          capture?.setPaused(true);
          voiceRef.current = 'audio';
          setVoice('audio');
          const turnEpoch = epoch.current;
          const abort = new AbortController();
          audio.current = abort;
          try {
            const outcome = await runDeepDiveVoiceTurn({
              client: activeClient,
              id: stateIdRef.current || activeId,
              lang: 'auto',
              wavBase64: clip.wavBase64,
              hwnd: 0,
              profile: '',
              signal: abort.signal,
              isCurrent: () => myMicEpoch === micEpoch.current && turnEpoch === epoch.current && !micMutedRef.current,
              onRefreshState: (refreshed) => {
                if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
                  stateIdRef.current = refreshed.id;
                  setState(refreshed);
                }
              },
              onAudioCount: () => setState((s) => ({ ...s, audio: (s.audio || 0) + 1 })),
              onSubmitting: () => {
                setDraft('');
                setReview('');
                setMark(null);
                sendingRef.current = true;
                setSending(true);
                setState((prev) => ({
                  ...prev,
                  answer: '',
                  annotation: null,
                  annotations: [],
                  ink: undefined,
                  ai_cursor: null,
                  click_at_ms: undefined,
                  reason: '',
                  proposal: undefined,
                  phase: 'thinking',
                  orb_state: 'model',
                  status_label: 'Thinking',
                }));
              },
            });
            if (myMicEpoch !== micEpoch.current || turnEpoch !== epoch.current) return;
            if (outcome.kind === 'submitted') {
              setHint('');
              setState(outcome.state);
            } else if (outcome.kind === 'fatal') {
              stopWithFatal(outcome.reason);
              return;
            } else if (outcome.kind === 'error') {
              setHint(outcome.reason);
              const status = await activeClient.deepDive('status').catch(() => null);
              if (status && myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
                stateIdRef.current = status.id;
                setState(status);
              }
            }
          } catch {
            if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current && !micMutedRef.current) {
              setHint('unverified');
            }
          } finally {
            if (audio.current === abort) audio.current = null;
            if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
              sendingRef.current = false;
              setSending(false);
              if (
                mic.current &&
                !micMutedRef.current &&
                !busyRef.current &&
                !fatalRef.current &&
                visibleRef.current
              ) {
                mic.current.setPaused(false);
                voiceRef.current = 'listening';
                setVoice('listening');
              } else if (voiceRef.current === 'audio') {
                voiceRef.current = '';
                setVoice('');
              }
            }
          }
        },
      });
      if (myMicEpoch !== micEpoch.current || micMutedRef.current || !visibleRef.current || fatalRef.current) {
        await ctrl.stop();
        return;
      }
      mic.current = ctrl;
      if (busyRef.current || sendingRef.current || voiceRef.current === 'audio') {
        ctrl.setPaused(true);
      } else {
        ctrl.setPaused(false);
        voiceRef.current = 'listening';
        setVoice('listening');
      }
    } catch {
      stopWithFatal('permission');
    } finally {
      if (myMicEpoch === micEpoch.current) {
        micStarting.current = false;
      }
    }
  };

  const toggleVoiceMode = async () => {
    if (!micMutedRef.current) {
      setMicMutedSync(true);
      stopMic();
      return;
    }
    setMicMutedSync(false);
    if (hint === 'permission') setHint('');
    if (!busyRef.current && !isFatalVoiceReason(state.reason)) {
      expand(false);
    }
    if (clientRef.current && visibleRef.current && stateIdRef.current && !mic.current) {
      await startWarmMic();
    }
  };

  // Persistent always-on warm mic lifecycle: auto-arm on ready, pause while busy/STT/sending, instant resume on any non-busy phase.
  useEffect(() => {
    if (!visible || !client || !state.id || micMuted || fatal) {
      if (micMuted || fatal || !visible) {
        if (mic.current || micStarting.current || voiceRef.current) {
          stopMic();
        }
      }
      return;
    }
    if (!mic.current) {
      void startWarmMic();
      return;
    }
    const shouldPause = busy || sending || voice === 'audio';
    if (shouldPause) {
      if (!mic.current.isPaused()) {
        mic.current.setPaused(true);
      }
      if (voice === 'listening') {
        voiceRef.current = '';
        setVoice('');
      }
    } else if (mic.current.isListening()) {
      mic.current.setPaused(false);
      if (voice !== 'listening') {
        voiceRef.current = 'listening';
        setVoice('listening');
      }
    } else {
      mic.current = null;
      scheduleMicRestart();
    }
  }, [visible, client, state.id, state.phase, busy, sending, voice, micMuted, fatal, micGeneration]);

  const p = state.proposal;
  const ready = canSubmit(draft, review, voice === 'audio') && !!state.id && !busy && !sending;
  const note = hint || review || state.reason || '';
  const orbState = resolveOrbState(state.phase, voice, sending, state.orb_state);
  const statusPill = resolveOrbStatusLabel(orbState, state.phase, voice, state.status_label);
  const showConfirmedPulse = isFreshClickPulse(state.click_at_ms, pulseClock);
  const parkOrb = state.phase === 'executing' || showConfirmedPulse;

  useEffect(() => {
    if (
      state.phase === 'approval' ||
      state.reason === 'login_401' ||
      state.reason === 'limit_429' ||
      state.reason === 'deepdive_limit' ||
      hint === 'login_401' ||
      hint === 'limit_429' ||
      hint === 'deepdive_limit' ||
      hint === 'permission'
    ) {
      expand(true);
    }
  }, [state.phase, state.reason, hint]);

  useEffect(() => {
    if (!visible || onClose || !isTauriEnvironment()) return;
    let live = true;
    const run = async () => {
      const { invoke } = await import('@tauri-apps/api/core');
      const aiPoint = state.ai_cursor ?? state.ink ?? mark?.xy ?? state.annotation?.anchor ?? null;
      const answerText = sanitizeDeepDiveDisplayText(state.answer || state.annotation?.text || '');
      const hasAiCursor = Array.isArray(state.ai_cursor) && state.ai_cursor.length === 2;
      const isPhysical = hasAiCursor
        ? false
        : Boolean(state.annotation?.physical ?? (state.subject === 'physical' || mark?.physical));
      const rawAnnotations = Array.isArray(state.annotations) ? state.annotations : [];
      const sanitizedAnnotations: DeepDiveAnnotation[] = rawAnnotations.map((item) => ({
        ...item,
        text: sanitizeDeepDiveDisplayText(item.text || ''),
      }));
      const annotation: DeepDiveAnnotation | null = state.annotation
        ? { ...state.annotation, text: sanitizeDeepDiveDisplayText(state.annotation.text || '') }
        : sanitizedAnnotations[0] ??
          (answerText
            ? {
                text: answerText,
                kind: aiPoint ? 'label' : 'answer',
                anchor: aiPoint,
                physical: isPhysical,
                region: 'top',
                turn_id: state.id,
              }
            : null);
      const annotationsToSend =
        sanitizedAnnotations.length > 0
          ? sanitizedAnnotations
          : annotation
            ? [annotation]
            : [];
      if (!live) return;
      await invoke('deepdive_surface', {
        expanded,
        text: answerText,
        point: aiPoint,
        physical: isPhysical,
        follow: false,
        pulse: showConfirmedPulse,
        park_orb: parkOrb,
        has_approval: state.phase === 'approval',
        annotation,
        annotations: annotationsToSend,
        orb_state: orbState,
        status_label: statusPill || null,
        click_at_ms: state.click_at_ms ?? null,
        action_seq: state.action_seq ?? null,
        id: state.id || null,
        region: annotation?.region ?? 'top',
      });
    };
    void run().catch(() => {
      if (live) setHint('unverified');
    });
    return () => {
      live = false;
    };
  }, [
    visible,
    expanded,
    state.phase,
    state.id,
    state.answer,
    state.annotation,
    state.annotations,
    state.ai_cursor,
    state.ink,
    state.status_label,
    state.click_at_ms,
    state.action_seq,
    state.subject,
    mark,
    location,
    orbState,
    statusPill,
    parkOrb,
    showConfirmedPulse,
    onClose,
  ]);

  const orb = (
    <button
      type="button"
      aria-label="DeepDive"
      data-testid="deepdive-orb"
      data-orb-state={orbState}
      className="dd-orb"
      onPointerDown={(e) => {
        down.current = [e.screenX, e.screenY];
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (e.buttons !== 1 || expanded || !isTauriEnvironment() || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        if (Math.hypot(e.screenX - down.current[0], e.screenY - down.current[1]) < 4) return;
        e.currentTarget.releasePointerCapture(e.pointerId);
        void import('@tauri-apps/api/window').then(async (m) => {
          await m.getCurrentWindow().startDragging();
          relocate((n) => n + 1);
        });
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (busy || voice === 'audio') {
          void command('stop');
        } else {
          void close();
        }
      }}
      onClick={(e) => {
        if (e.detail && Math.hypot(e.screenX - down.current[0], e.screenY - down.current[1]) > 5) return;
        const next = !expanded;
        expand(next);
        if (next) window.setTimeout(() => input.current?.focus(), 100);
      }}
      title={busy || voice === 'audio' ? tr('stop') : 'DeepDive'}
    >
      <SkydiveEmblem size={expanded ? 28 : 52} active animated={orbState !== 'idle'} state={orbState} />
    </button>
  );

  if (!expanded && (!onClose || isTauriEnvironment())) {
    return (
      <div className="dd-float" data-testid="deepdive-window">
        {orb}
        {statusPill && (
          <span
            className="dd-orb-pill"
            data-testid="deepdive-orb-pill"
            data-orb-state={orbState}
            data-status={statusPill}
          >
            {statusPill}
          </span>
        )}
      </div>
    );
  }

  const panel = (
    <section
      className={`deepdive ${state.phase === 'approval' ? 'has-approval' : ''}`}
      aria-label="DeepDive"
      data-testid="deepdive-window"
    >
      <header data-tauri-drag-region>
        {orb}
        <GripVertical size={13} />
        <strong>DeepDive</strong>
        <span role="status" data-testid="deepdive-state" data-orb-state={orbState}>
          {tr(voice || state.phase)}
        </span>
        <div className="dd-actions">
          <button
            type="button"
            aria-label={tr('clear_memory')}
            title={tr('clear_memory')}
            data-testid="deepdive-clear-memory"
            disabled={sending || !state.id || (state.memory_count || 0) <= 0}
            onClick={() => void clearMemory()}
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            aria-label={tr('stop')}
            title={tr('stop')}
            data-testid="deepdive-stop"
            disabled={!busy && voice !== 'audio' && !sending && !state.answer && !state.annotation && !(state.annotations?.length) && !review}
            onClick={() => void command('stop')}
          >
            <Square size={12} />
          </button>
          <button
            type="button"
            aria-label={tr('close')}
            title={tr('close')}
            data-testid="deepdive-close"
            onClick={() => void close()}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      {note && tr(note) && (
        <div className="dd-note" data-testid="deepdive-note" data-reason={note} role="status">
          {tr(note)}
        </div>
      )}

      {p && state.phase === 'approval' && (
        <div className="dd-proposal" data-testid="dd-approval">
          <b>
            {p.action} · {state.subject}
          </b>
          {p.recipient && <div className="dd-proposal-recipient">{p.recipient}</div>}
          {p.text && <pre>{p.text}</pre>}
          <div className="dd-proposal-expected">→ {p.expected}</div>
          <div className="dd-proposal-actions">
            <button
              type="button"
              className="dd-approve"
              data-testid="dd-approve"
              disabled={sending}
              onClick={() => void command('approve')}
            >
              <Check size={13} />
              {p.action === 'send' ? tr('send') : tr('yes')}
            </button>
            <button
              type="button"
              className="dd-cancel"
              data-testid="dd-cancel"
              disabled={sending}
              onClick={() => void command('stop')}
            >
              {tr('cancel')}
            </button>
          </div>
        </div>
      )}

      <footer>
        <input
          type="text"
          aria-label={tr('input')}
          placeholder={tr('input')}
          maxLength={4096}
          data-testid="deepdive-input"
          ref={input}
          value={draft}
          disabled={voice === 'audio'}
          onChange={(e) => {
            setDraft(e.target.value);
            if (review) setReview(e.target.value ? reviewSpeech(e.target.value) : '');
            setHint('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (ready) void command('start');
            }
          }}
        />
        {voice === 'listening' && (
          <button type="button" aria-label={tr('finish')} onClick={() => mic.current?.finish?.()}>
            <Check size={14} />
          </button>
        )}
        <button
          type="button"
          title={micMuted ? tr('unmute') : tr('mute')}
          aria-label={micMuted ? tr('unmute') : tr('mute')}
          data-testid="deepdive-mic"
          data-muted={micMuted ? 'true' : 'false'}
          aria-pressed={!micMuted}
          disabled={!state.id}
          onClick={() => void toggleVoiceMode()}
        >
          {micMuted ? <MicOff size={15} /> : <Mic size={15} />}
        </button>
        <button
          type="button"
          className="dd-send"
          data-testid="deepdive-send"
          aria-label={tr('send')}
          disabled={!ready}
          onClick={() => void command('start')}
        >
          <ArrowUp size={16} />
        </button>
      </footer>
    </section>
  );

  return onClose ? <div className="dd-backdrop">{panel}</div> : panel;
}

import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, GripVertical, Mic, Square, X } from 'lucide-react';
import { closeSkydiveWindow, detectRuntimeConnection, isTauriEnvironment, RuntimeApiClient } from '../lib/runtime';
import { useI18n } from '../lib/i18n';
import {
  activePhase,
  canSubmit,
  isFreshClickPulse,
  resolveOrbState,
  reviewSpeech,
  type DeepDiveAnnotation,
  type DiveState,
} from '../lib/deepDive';
import { startLiveVadCapture, type LiveVadController } from '../lib/voiceRecorder';
import { StudioSelect } from './StudioSelect';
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
  listening: ['Listening · one turn', 'Tinglayapman · bir marta', 'Слушаю · одна реплика'],
  connecting: ['Connecting…', 'Ulanyapman…', 'Подключение…'],
  audio: ['Transcribing…', 'Nutqni o‘qiyapman…', 'Распознаю…'],
  error: ['Attention', 'Diqqat', 'Внимание'],
  stop: ['Stop', 'To‘xtatish', 'Стоп'],
  close: ['Close', 'Yopish', 'Закрыть'],
  cancel: ['Cancel', 'Bekor qilish', 'Отмена'],
  login_401: ['401 · Sign in to Gemini Minis first.', '401 · Avval Gemini Minis hisobiga kiring.', '401 · Войдите в Gemini Minis.'],
  limit_429: ['429 · Limit reached. Try again later.', '429 · Limit tugadi. Keyinroq urinib ko‘ring.', '429 · Лимит исчерпан. Повторите позже.'],
  target_changed: ['Target changed. Select it again.', 'Nishon o‘zgardi. Qayta tanlang.', 'Цель изменилась. Выберите снова.'],
  handover: ['Select an isolated browser. Handle login and CAPTCHA yourself.', 'Ajratilgan brauzerni tanlang. Login va CAPTCHA’ni o‘zingiz bajaring.', 'Выберите отдельный браузер. Вход и CAPTCHA вручную.'],
  clarify: ['Please specify the action and target.', 'Amal va nishonni aniqlashtiring.', 'Уточните действие и цель.'],
  unverified: ['Result not confirmed. Check before retrying.', 'Natija tasdiqlanmadi. Takrorlashdan oldin tekshiring.', 'Результат не подтверждён. Проверьте перед повтором.'],
  cancelled: ['Cancelled', 'Bekor qilindi', 'Отменено'],
  review: ['Check the transcript. Send only if you addressed DeepDive.', 'Matnni tekshiring. Faqat DeepDive’ga aytgan bo‘lsangiz yuboring.', 'Проверьте текст. Отправьте только свою команду для DeepDive.'],
  continue: ['Finish the sentence or add detail.', 'Gapni tugating yoki aniqlashtiring.', 'Закончите фразу или уточните.'],
  repeat: ['Unclear audio. Repeat one voice at a time.', 'Ovoz noaniq. Bittadan gapiring.', 'Неясная речь. Говорите по одному.'],
  mic: ['Record one turn', 'Bir gapni yozish', 'Записать фразу'],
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
  const [review, setReview] = useState('');
  const [hint, setHint] = useState(initialHint);
  const [visible, setVisible] = useState(!isTauriEnvironment() || !!onClose || !!initialState);
  const [targets, setTargets] = useState<DiveState>();
  const [target, setTarget] = useState('');
  const [sending, setSending] = useState(false);
  const [lang, setLang] = useState(locale === 'uz' ? 'uz' : 'auto');
  const [expanded, expand] = useState(initialExpanded ?? Boolean(!isTauriEnvironment() && onClose));
  const [location, relocate] = useState(0);
  const [mark, setMark] = useState<{ xy: [number, number]; physical: boolean } | null>(null);
  const [pulseClock, setPulseClock] = useState(() => Date.now());

  const input = useRef<HTMLInputElement>(null);
  const epoch = useRef(0);
  const mic = useRef<LiveVadController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const audio = useRef<AbortController | null>(null);
  const down = useRef<[number, number]>([0, 0]);
  const busy = activePhase(state.phase);

  const stopMic = () => {
    window.clearTimeout(timer.current);
    audio.current?.abort();
    audio.current = null;
    const current = mic.current;
    mic.current = null;
    void current?.stop();
    setVoice('');
  };

  const reset = () => {
    epoch.current++;
    expand(false);
    setMark(null);
    stopMic();
    setReview('');
    setHint('');
    setDraft('');
    setTarget('');
    setTargets(undefined);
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
          orb_state: 'idle',
          click_at_ms: null,
          action_seq: null,
          id: null,
          region: null,
        });
      } catch {
        // closeSkydiveWindow below also clears overlay state
      }
    }
    if (onClose) onClose();
    else await closeSkydiveWindow();
  };

  const command = async (op: string) => {
    if (!client || (!state.id && op !== 'stop')) return;
    if (sending && op !== 'stop') return;
    const tag = ++epoch.current;
    stopMic();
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
        ink: undefined,
        click_at_ms: undefined,
        reason: '',
        proposal: undefined,
        phase: 'stopped',
        orb_state: 'idle',
      }));
    }
    if (op === 'start') {
      setMark(null);
      expand(false);
      setState({
        ...state,
        answer: '',
        annotation: null,
        ink: undefined,
        click_at_ms: undefined,
        reason: '',
        proposal: undefined,
        phase: 'thinking',
        orb_state: 'model',
      });
    }
    try {
      const payload = {
        id: state.id,
        text: draft,
        source: review ? 'voice_reviewed' : 'typed',
        hwnd: target.startsWith('w:') ? Number(target.slice(2)) : 0,
        profile: target.startsWith('p:') ? target.slice(2) : '',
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

  const choose = async (value: string) => {
    if (!client) return;
    if (!value.startsWith('p:')) {
      setTarget(value);
      return;
    }
    const tag = epoch.current;
    setSending(true);
    try {
      const res = await client.deepDive('browser', { id: state.id, profile: value.slice(2) });
      if (epoch.current !== tag) return;
      if (res.profile) {
        const list = await client.deepDive('targets');
        if (tag !== epoch.current) return;
        setTarget('p:' + res.profile);
        setTargets(list);
        setHint('handover');
      } else setHint(res.reason || 'unverified');
    } catch {
      if (epoch.current === tag) setHint('unverified');
    } finally {
      if (tag === epoch.current) setSending(false);
    }
  };

  const listenOnce = async () => {
    if (voice) {
      ++epoch.current;
      stopMic();
      return;
    }
    if (!client || busy || sending || !visible || !state.id) return;
    const tag = ++epoch.current;
    setVoice('listening');
    setHint('');
    const fail = (why: string) => {
      if (tag === epoch.current) {
        epoch.current++;
        stopMic();
        setHint(why);
      }
    };
    timer.current = window.setTimeout(() => fail('repeat'), 22000);
    try {
      const ctrl = await startLiveVadCapture({
        oneTurn: true,
        onError: () => fail('repeat'),
        onSpeechCommit: async (clip) => {
          if (tag !== epoch.current || !mic.current) return;
          window.clearTimeout(timer.current);
          const capture = mic.current;
          mic.current = null;
          setVoice('audio');
          await capture.stop();
          if (tag !== epoch.current) return;
          const abort = new AbortController();
          audio.current = abort;
          try {
            const res = await client.deepDive('audio', { id: state.id, lang, audio: clip.wavBase64 }, abort.signal);
            if (tag !== epoch.current) return;
            if (!res.text) {
              fail(res.reason || 'repeat');
              return;
            }
            setVoice('');
            setState((s) => ({ ...s, audio: (s.audio || 0) + 1 }));
            const text = (draft + ' ' + res.text).trim();
            setDraft(text);
            setReview(reviewSpeech(text));
            expand(true);
            input.current?.focus();
          } catch {
            fail('unverified');
          }
        },
      });
      if (tag !== epoch.current) {
        await ctrl.stop();
        return;
      }
      mic.current = ctrl;
    } catch {
      fail('permission');
    }
  };

  const p = state.proposal;
  const ready = canSubmit(draft, review, !!voice) && !!state.id && !busy && !sending;
  const note = hint || review || state.reason || '';
  const disabled = busy || sending || !!voice || !state.id;
  const orbState = resolveOrbState(state.phase, voice, sending, state.orb_state);
  const showConfirmedPulse = isFreshClickPulse(state.click_at_ms, pulseClock);
  const parkOrb = state.phase === 'executing' || showConfirmedPulse;

  useEffect(() => {
    if (
      state.phase === 'approval' ||
      state.phase === 'error' ||
      state.reason === 'login_401' ||
      state.reason === 'limit_429' ||
      review ||
      hint
    ) {
      expand(true);
    }
  }, [state.phase, state.reason, review, hint]);

  useEffect(() => {
    if (!visible || onClose || !isTauriEnvironment()) return;
    let live = true;
    let followTimer = 0;
    const run = async () => {
      const { invoke } = await import('@tauri-apps/api/core');
      const follow = state.phase === 'executing';
      const ink = state.ink ?? mark?.xy ?? state.annotation?.anchor ?? null;
      const answerText = state.answer || state.annotation?.text || '';
      const annotation: DeepDiveAnnotation | null =
        state.annotation ??
        (answerText
          ? {
              text: answerText,
              kind: ink ? 'label' : 'answer',
              anchor: ink,
              physical: state.subject === 'physical' || !!mark?.physical,
              region: 'top',
              turn_id: state.id,
            }
          : null);
      const send = async () => {
        if (!live) return;
        await invoke('deepdive_surface', {
          expanded,
          text: answerText,
          point: ink,
          physical: Boolean(annotation?.physical ?? (state.subject === 'physical' || mark?.physical)),
          follow,
          pulse: showConfirmedPulse,
          park_orb: parkOrb,
          has_approval: state.phase === 'approval',
          annotation,
          orb_state: orbState,
          click_at_ms: state.click_at_ms ?? null,
          action_seq: state.action_seq ?? null,
          id: state.id || null,
          region: annotation?.region ?? 'top',
        });
        if (!live) return;
        if (follow) {
          followTimer = window.setTimeout(() => void send().catch(() => setHint('unverified')), 45);
        }
      };
      await send();
    };
    void run().catch(() => {
      if (live) setHint('unverified');
    });
    return () => {
      live = false;
      window.clearTimeout(followTimer);
    };
  }, [
    visible,
    expanded,
    state.phase,
    state.id,
    state.answer,
    state.annotation,
    state.ink,
    state.click_at_ms,
    state.action_seq,
    state.subject,
    mark,
    location,
    orbState,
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
        void close();
      }}
      onClick={(e) => {
        if (e.detail && Math.hypot(e.screenX - down.current[0], e.screenY - down.current[1]) > 5) return;
        if (!expanded && busy && state.phase !== 'approval') {
          void command('stop');
          return;
        }
        const next = !expanded;
        expand(next);
        if (next) window.setTimeout(() => input.current?.focus(), 100);
      }}
      title={busy ? tr('stop') : 'DeepDive'}
    >
      <SkydiveEmblem size={expanded ? 28 : 52} active animated={orbState !== 'idle'} />
    </button>
  );

  if (!expanded && (!onClose || isTauriEnvironment())) {
    return (
      <div className="dd-float" data-testid="deepdive-window">
        {orb}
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
            aria-label={tr('stop')}
            title={tr('stop')}
            data-testid="deepdive-stop"
            disabled={!busy && !voice && !sending && !state.answer && !state.annotation && !review}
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

      <div
        className="dd-controls"
        ref={(node) => {
          if (node) node.inert = disabled;
        }}
      >
        <div
          className="dd-target"
          title={tr('share')}
          onPointerDown={() => {
            if (!disabled) void client?.deepDive('targets').then(setTargets).catch(() => setHint('unverified'));
          }}
          onFocus={() => {
            if (!disabled && !targets)
              void client?.deepDive('targets').then(setTargets).catch(() => setHint('unverified'));
          }}
        >
          <StudioSelect
            ariaLabel={tr('share')}
            placement="up"
            compact
            testId="dd-target"
            value={target}
            onChange={(v) => {
              if (!disabled) void choose(v);
            }}
            options={[
              { value: '', label: tr('off') },
              { value: 'p:', label: tr('browser') },
              ...(targets?.profiles || []).map((x, i) => ({ value: 'p:' + x.id, label: x.name + ' ' + (i + 1) })),
              ...(targets?.windows || []).map((w) => ({ value: 'w:' + w.hwnd, label: w.title })),
            ]}
          />
        </div>
        <StudioSelect
          placement="up"
          compact
          ariaLabel="STT"
          value={lang}
          onChange={(v) => {
            if (!disabled) setLang(v);
          }}
          options={['auto', 'uz', 'ru', 'en'].map((value) => ({ value, label: value.toUpperCase() }))}
        />
        <span>
          {tr('limits')} · {state.requests || 0}/12 · {state.audio || 0}/6
        </span>
      </div>

      <footer>
        <input
          type="text"
          aria-label={tr('input')}
          placeholder={tr('input')}
          maxLength={4096}
          data-testid="deepdive-input"
          ref={input}
          value={draft}
          disabled={!!voice}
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
          title={voice ? tr('stop') : tr('mic')}
          aria-label={voice ? tr('stop') : tr('mic')}
          data-testid="deepdive-mic"
          aria-pressed={!!voice}
          disabled={busy || sending || !state.id}
          onClick={() => void listenOnce()}
        >
          <Mic size={15} />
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

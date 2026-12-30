import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, AudioLines, Check, Ellipsis, Eye, EyeOff, GripVertical, Settings2, Mic, MicOff, Pause, Play, RotateCcw, Square, X } from 'lucide-react';
import { closeSkydiveWindow, detectRuntimeConnection, isTauriEnvironment, RuntimeApiClient } from '../lib/runtime';
import { useI18n } from '../lib/i18n';
import {
  activePhase,
  canSubmit,
  computeComposerRows,
  formatRetryCountdownSec,
  isFreshClickPulse,
  isNoiseTranscript,
  resolveOrbState,
  resolveOrbStatusLabel,
  reviewSpeech,
  sanitizeDeepDiveDisplayText,
  type DeepDiveAnnotation,
  type DiveState,
} from '../lib/deepDive';
import {
  applyThemeToDocument,
  normalizeThemePref,
  readStoredTheme,
  subscribeThemeChanges,
} from '../lib/theme';
import {
  buildVoiceProfile,
  extractEnvelope10ms,
  extractVoiceFeatures,
  verifySpeakerAgainstProfile,
  type DeepDiveVoiceProfile,
  type SpeakerVerificationResult,
  type VoiceClipFeatures,
} from '../lib/voiceProfile';
import {
  captureAmbientNoiseFloor,
  compressVoiceClip,
  startLiveVadCapture,
  type LiveVadController,
  type RecordedVoiceClip,
} from '../lib/voiceRecorder';
import { SkydiveEmblem } from './SkydiveEmblem';
import { DeepDiveSetup, type DiveConsent } from './DeepDiveSetup';
import { DeepDiveFollowUps } from '../lib/deepDiveFollowUps';
import '../styles/deepDive.css';

const labels: Record<string, string[]> = {
  gate_local: ['Local speech model required for follow-ups.', 'Band paytda buyruq uchun lokal nutq modeli kerak.', 'Для команд во время работы нужна локальная модель.'],
  gate_local_brief: ['Local model needed','Lokal model kerak','Нужна локальная модель'],
  stt_loading: ['Preparing speech model…', 'Nutq modeli tayyorlanyapti…', 'Подготовка модели речи…'],
  stt_unavailable: ['Speech model unavailable. Check internet and disk space, then unmute to retry.', 'Nutq modeli yuklanmadi. Internet va disk joyini tekshirib, mikrofonni qayta yoqing.', 'Модель речи недоступна. Проверьте сеть и место на диске, затем снова включите микрофон.'],
  screen_permission: ['Allow screen access in setup.', 'Sozlamada ekran ruxsatini bering.', 'Разрешите доступ к экрану.'],
  setup: ['Languages and permissions', 'Tillar va ruxsatlar', 'Языки и разрешения'],
  ready: ['Ready', 'Tayyor', 'Готово'],
  idle: ['Ready', 'Tayyor', 'Готово'],
  paused: ['Paused', 'Pauza', 'Пауза'],
  pause: ['Pause', 'Pauza', 'Пауза'],
  resume: ['Resume', 'Davom ettirish', 'Продолжить'],
  thinking: ['Checking…', 'Tekshiryapman…', 'Проверяю…'],
  model: ['Checking…', 'Tekshiryapman…', 'Проверяю…'],
  executing: ['Acting…', 'Bajaryapman…', 'Выполняю…'],
  action: ['Acting…', 'Bajaryapman…', 'Выполняю…'],
  waiting: ['Waiting…', 'Kutyapman…', 'Ожидание…'],
  stopped: ['Stopped', 'To‘xtatildi', 'Остановлено'],
  approval: ['Review action', 'Amalni tekshiring', 'Проверьте действие'],
  done: ['Ready', 'Tayyor', 'Готово'],
  verified: ['Result verified', 'Natija tekshirildi', 'Результат проверен'],
  check: ['Check the result', 'Natijani tekshiring', 'Проверьте результат'],
  listening: ['Listening', 'Tinglayapman', 'Слушаю'],
  connecting: ['Connecting…', 'Ulanyapman…', 'Подключение…'],
  audio: ['Transcribing…', 'Nutqni o‘qiyapman…', 'Распознаю…'],
  transcribing_pill: ['Transcribing…', 'Eshitilmoqda…', 'Распознаю…'],
  backend_error: ['Error', 'Xatolik', 'Ошибка'],
  error: ['Attention', 'Diqqat', 'Внимание'],
  stop: ['Stop', 'To‘xtatish', 'Стоп'],
  close: ['Close', 'Yopish', 'Закрыть'],
  cancel: ['Cancel', 'Bekor qilish', 'Отмена'],
  retry: ['Retry', 'Qayta urinish', 'Повторить'],
  retrying_in: ['Retrying in', 'Qayta urinish:', 'Повтор через'],
  waiting_retry_hint: ['Rate limit cooldown active — you can cancel anytime.', 'Vaqtinchalik kutish — istalgan vaqtda bekor qilishingiz mumkin.', 'Ожидание после лимита — можно отменить в любой момент.'],
  login_401: ['401 · Sign in to Gemini Minis first.', '401 · Avval Gemini Minis hisobiga kiring.', '401 · Войдите в Gemini Minis.'],
  limit_429: ['429 · Limit reached. Try again later.', '429 · Limit tugadi. Keyinroq urinib ko‘ring.', '429 · Лимит исчерпан. Повторите позже.'],
  all_providers_cooldown: [
    'All AI providers are temporarily cooling down. Wait a moment and retry.',
    'Barcha AI provayderlar vaqtincha kutish rejimida. Biroz kuting va qayta urining.',
    'Все провайдеры ИИ временно на паузе. Подождите немного и повторите.',
  ],
  deepdive_limit: [
    'Daily DeepDive limit reached (10 min/day on Free). Upgrade your plan or try tomorrow.',
    'Bugungi DeepDive limiti tugadi (Tekin tarifda kuniga 10 daqiqa). Tarifni oshiring yoki ertaga urining.',
    'Дневной лимит DeepDive исчерпан (10 мин/день на Free). Обновите тариф или попробуйте завтра.',
  ],
  quota_exceeded: [
    'Usage quota exceeded. Upgrade your plan or try again later.',
    'Foydalanish kvotasi tugadi. Tarifni oshiring yoki keyinroq urining.',
    'Квота использования исчерпана. Обновите тариф или повторите позже.',
  ],
  provider_auth_failed: [
    'AI provider authentication failed. Check server API credentials or switch model.',
    'AI provayder autentifikatsiyasi xato berdi. Server kalitlarini tekshiring yoki modelni almashtiring.',
    'Ошибка авторизации провайдера ИИ. Проверьте ключи на сервере или смените модель.',
  ],
  unsupported_capability: [
    'Selected AI model does not support this action. Try a different model or instruction.',
    'Tanlangan AI model bu amalni qo‘llab-quvvatlamaydi. Boshqa model yoki buyruqni sinab ko‘ring.',
    'Выбранная модель ИИ не поддерживает это действие. Попробуйте другую модель или запрос.',
  ],
  waf_blocked: [
    'Request was blocked by the upstream firewall (WAF). Try again or rephrase.',
    'So‘rov tashqi xavfsizlik filtri (WAF) tomonidan bloklandi. Qayta urining yoki boshqacha yozing.',
    'Запрос заблокирован фильтром безопасности (WAF). Повторите или перефразируйте.',
  ],
  target_changed: ['Target changed. Select it again.', 'Nishon o‘zgardi. Qayta tanlang.', 'Цель изменилась. Выберите снова.'],
  handover: ['Select an isolated browser. Handle login and CAPTCHA yourself.', 'Ajratilgan brauzerni tanlang. Login va CAPTCHA’ni o‘zingiz bajaring.', 'Выберите отдельный браузер. Вход и CAPTCHA вручную.'],
  clarify: ['Please specify the action and target.', 'Amal va nishonni aniqlashtiring.', 'Уточните действие и цель.'],
  unverified: ['Result not confirmed. Check before retrying.', 'Natija tasdiqlanmadi. Takrorlashdan oldin tekshiring.', 'Результат не подтверждён. Проверьте перед повтором.'],
  timeout: ['AI response timed out. Try again.', 'AI javobi kechikdi. Qayta urinib ko‘ring.', 'Время ожидания ответа AI истекло. Повторите.'],
  provider_unavailable: ['AI service temporarily unavailable. Try again.', 'AI xizmati vaqtincha ishlamayapti. Qayta urinib ko‘ring.', 'Сервис AI временно недоступен. Повторите.'],
  max_steps: ['Stopped after max steps. Check the screen.', 'Maksimal qadamlar bajarildi. Ekranni tekshiring.', 'Достигнут лимит шагов. Проверьте экран.'],
  uipi_blocked: [
    'Blocked by Windows Administrator protection (UIPI). Run as Administrator to control elevated apps like Task Manager.',
    'Windows Administrator himoyasi (UIPI) blokladi. Task Manager kabi oynalarni boshqarish uchun Administrator sifatida ishga tushiring.',
    'Заблокировано защитой администратора Windows (UIPI). Запустите от имени администратора для управления такими окнами.',
  ],
  cancelled: ['Cancelled', 'Bekor qilindi', 'Отменено'],
  review: ['Check the transcript. Send only if you addressed DeepDive.', 'Matnni tekshiring. Faqat DeepDive’ga aytgan bo‘lsangiz yuboring.', 'Проверьте текст. Отправьте только свою команду для DeepDive.'],
  continue: ['Finish the sentence or add detail.', 'Gapni tugating yoki aniqlashtiring.', 'Закончите фразу или уточните.'],
  repeat: ['Unclear audio. Repeat one voice at a time.', 'Ovoz noaniq. Bittadan gapiring.', 'Неясная речь. Говорите по одному.'],
  mic: ['Voice mode', 'Ovozli rejim', 'Голосовой режим'],
  ask_deepdive: ['Ask DeepDive', 'DeepDive’dan so‘rang', 'Спросить DeepDive'],
  controls: ['More controls', 'Boshqaruvlar', 'Другие действия'],
  minimize: ['Minimize', 'Kichraytirish', 'Свернуть'],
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
  you_prefix: ['You: ', 'Siz: ', 'Вы: '],
  calibrate: ['Voice test / calibration', 'Ovoz testi / kalibratsiya', 'Тест голоса / калибровка'],
  cal_title: ['Voice Calibration', 'Ovoz kalibratsiyasi', 'Калибровка голоса'],
  cal_ambient: [
    '1. Measuring room noise (stay quiet for 1.5s)...',
    '1. Xona shovqini o‘lchanmoqda (1.5s jim turing)...',
    '1. Замер шума комнаты (тишина 1.5с)...',
  ],
  cal_enroll_1_label: ['2/4 · Phrase 1 of 3 — speak normally:', '2/4 · 1-ibora (3 tadan) — oddiy ovozda ayting:', '2/4 · Фраза 1 из 3 — скажите обычно:'],
  cal_enroll_2_label: ['2/4 · Phrase 2 of 3 — speak normally:', '2/4 · 2-ibora (3 tadan) — oddiy ovozda ayting:', '2/4 · Фраза 2 из 3 — скажите обычно:'],
  cal_enroll_3_label: ['2/4 · Phrase 3 of 3 — speak normally:', '2/4 · 3-ibora (3 tadan) — oddiy ovozda ayting:', '2/4 · Фраза 3 из 3 — скажите обычно:'],
  cal_prompt_1: ['Salom DeepDive, meni eshityapsanmi?', 'Salom DeepDive, meni eshityapsanmi?', 'Salom DeepDive, meni eshityapsanmi?'],
  cal_prompt_2: ['Chrome’ni ochib profilimni ko‘rsat', 'Chrome’ni ochib profilimni ko‘rsat', 'Chrome’ni ochib profilimni ko‘rsat'],
  cal_prompt_3: ['Mana shu tugmani belgilab ber, lekin yopma', 'Mana shu tugmani belgilab ber, lekin yopma', 'Mana shu tugmani belgilab ber, lekin yopma'],
  cal_testing: ['Checking voiceprint and transcription…', 'Ovoz mosligi va STT tekshirilmoqda…', 'Проверяю голос и распознавание…'],
  cal_heard: ['Heard', 'Eshitildi', 'Услышано'],
  cal_match: ['Voice match', 'Ovoz mosligi', 'Совпадение голоса'],
  cal_source_mic: ['Source: Live mic', 'Manba: Jonli mikrofon', 'Источник: живой микрофон'],
  cal_save: ['Save and start', 'Saqlash va boshlash', 'Сохранить и начать'],
  cal_retry: ['Retry', 'Qayta urinish', 'Повторить'],
  cal_skip: ['Skip', 'O‘tkazib yuborish', 'Пропустить'],
  cal_start: ['Start test', 'Testni boshlash', 'Начать тест'],
  cal_ready_desc: [
    'Quick 3-phrase setup tunes mic sensitivity and blocks speaker/phone bleed.',
    '3 ta qisqa ibora mikrofon sezgirligini sozlaydi va karnay/telefon ovozini bloklaydi.',
    '3 короткие фразы настроят микрофон и отсекут звук динамиков и телефона.',
  ],
  capture_visible: ['Visible in screen share & recording', 'Ekran ulashish va yozishda ko‘rinadi', 'Видно при демонстрации и записи экрана'],
  capture_hidden: ['Hidden from screen share & recording', 'Ekran ulashish va yozishda yashirin', 'Скрыто при демонстрации и записи экрана'],
  gate_bleed_brief: ['Speaker audio', 'Karnay ovozi', 'Звук динамика'],
  gate_echo_brief: ['Speaker / Call', 'Karnay / Qo‘ng‘iroq ovozi', 'Динамик / звонок'],
  gate_external_brief: ['Phone speaker', 'Telefon ovozi', 'Телефон'],
  gate_mismatch_brief: ['Other voice', 'Boshqa ovoz', 'Другой голос'],
  gate_non_speech_brief: ['Repeat please', 'Qayta ayting', 'Повторите'],
  gate_bleed: ['Ignored speaker bleed', 'Kalonka ovozi e’tiborsiz qoldirildi', 'Звук из динамиков пропущен'],
  gate_echo: ['Speaker / call audio ignored', 'Karnay / Qo‘ng‘iroq ovozi e’tiborsiz qoldirildi', 'Звук динамика / звонка пропущен'],
  gate_external: ['Phone speaker audio ignored', 'Telefon ovozi e’tiborsiz qoldirildi', 'Звук телефона пропущен'],
  gate_mismatch: ['Other voice ignored', 'Boshqa ovoz e’tiborsiz qoldirildi', 'Другой голос пропущен'],
  gate_non_speech: ['Say it again', 'Qayta ayting', 'Повторите ещё раз'],
};



// Internal/benign reason codes that are state signals, not user-facing errors.
const SILENT_NOTE_REASONS = new Set([
  'noise',
  'stale',
  'ok',
  'done',
  'ready',
  'idle',
  'stopped',
  'paused',
  'cancelled',
  'interrupted',
  'non_speech',
  'observed',
  'stop',
  'listening',
  'thinking',
  'executing',
]);

export function shouldAutoExpandForState(
  phase: string,
  reason?: string | null,
  hint?: string | null,
): boolean {
  if (phase === 'approval' || phase === 'error' || phase === 'waiting') return true;
  const expandedReasons = new Set([
    'login_401',
    'limit_429',
    'all_providers_cooldown',
    'deepdive_limit',
    'quota_exceeded',
    'provider_auth_failed',
    'unsupported_capability',
    'waf_blocked',
    'permission',
    'timeout',
    'provider_unavailable',
    'clarify',
    'unverified',
    'max_steps',
    'uipi_blocked',
    'target_changed',
    'stt_unavailable',
  ]);
  return Boolean((reason && expandedReasons.has(reason)) || (hint && expandedReasons.has(hint)));
}

export interface TurnSubmitGuard {
  inFlight: boolean;
  lastText: string;
  lastSource: string;
  lastAtMs: number;
}

export function shouldDedupeTurnSubmit(
  guard: TurnSubmitGuard,
  text: string,
  source: string,
  nowMs = Date.now(),
  windowMs = 1500,
): boolean {
  if (guard.inFlight) return true;
  const norm = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!norm) return true;
  if (
    guard.lastText === norm &&
    guard.lastAtMs > 0 &&
    nowMs - guard.lastAtMs >= 0 &&
    nowMs - guard.lastAtMs < windowMs &&
    (guard.lastSource !== source || nowMs - guard.lastAtMs < 600)
  ) {
    return true;
  }
  return false;
}

export function shouldSubmitComposerKey(ev: {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}, composingFlag = false): boolean {
  if (ev.key !== 'Enter') return false;
  if (ev.shiftKey) return false;
  if (composingFlag || ev.isComposing || ev.keyCode === 229) return false;
  return true;
}

export function applyDeepDiveTheme(raw?: unknown): 'light' | 'dark' {
  if (raw === 'light' || raw === 'dark' || raw === 'system') {
    return applyThemeToDocument(normalizeThemePref(raw));
  }
  return applyThemeToDocument(readStoredTheme());
}

export function shouldShowIdleListening(
  phase: string,
  hint: string,
  reason?: string | null,
): boolean {
  if (phase !== 'ready' && phase !== 'listening') return false;
  if (hint && hint !== 'stt_loading' && !SILENT_NOTE_REASONS.has(hint)) return false;
  if (reason && reason !== 'observed' && !SILENT_NOTE_REASONS.has(reason)) return false;
  return true;
}

export function humanizeBackendNote(note: string): string {
  const clean = note
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  if (!clean) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function resolveVoiceStartThreshold(startThreshold?: number | null): number {
  const raw = typeof startThreshold === 'number' && Number.isFinite(startThreshold) ? startThreshold : 0.009;
  return Math.max(0.0055, Math.min(0.018, raw));
}

type CalibrationStep = 'idle' | 'ambient' | 'enroll_1' | 'enroll_2' | 'enroll_3' | 'verify';

function isValidVoiceProfile(raw: unknown): raw is DeepDiveVoiceProfile {
  if (!raw || typeof raw !== 'object') return false;
  const p = raw as Partial<DeepDiveVoiceProfile>;
  return (
    Array.isArray(p.cepstralMean) &&
    (p.cepstralMean.length === 12 || p.cepstralMean.length === 16) &&
    typeof p.startThreshold === 'number' &&
    Number.isFinite(p.startThreshold) &&
    typeof p.continueThreshold === 'number' &&
    Number.isFinite(p.continueThreshold)
  );
}

function readShowcasePreviewParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('dd_showcase') === '1';
  } catch {
    return false;
  }
}

function DeepDiveShowcaseBoard() {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    applyDeepDiveTheme();
    return subscribeThemeChanges(() => {});
  }, []);

  const sizes = [160, 54, 28, 22] as const;
  const states = [
    { key: 'idle', label: 'Idle', detail: 'Calm mint/seafoam cloud glow' },
    { key: 'listening', label: 'Listening', detail: 'Emerald acoustic wave pulse' },
    { key: 'model', label: 'Thinking', detail: 'Seafoam shimmer rotation' },
    { key: 'action', label: 'Action', detail: 'Emerald precision beacon' },
  ] as const;

  return (
    <main className="dd-showcase-board" data-testid="deepdive-showcase">
      <div className="dd-showcase-inner">
        <header className="dd-showcase-header">
          <SkydiveEmblem size={44} active animated state="model" />
          <div>
            <h1>DeepDive</h1>
            <p>Approved mint-emerald glass cloud &amp; right-down pointer prism identity</p>
          </div>
        </header>

        <section className="dd-showcase-section" aria-label="Scale lockups">
          <h2>Scale Verification</h2>
          <div className="dd-showcase-sizes">
            {sizes.map((sz) => (
              <div key={sz} className="dd-showcase-size-card">
                <div className="dd-showcase-stage">
                  <SkydiveEmblem size={sz} active animated={sz >= 54} state="idle" />
                </div>
                <span>{sz}px</span>
              </div>
            ))}
          </div>
        </section>

        <section className="dd-showcase-section" aria-label="Live states">
          <h2>Live States</h2>
          <div className="dd-showcase-states">
            {states.map((st) => (
              <div key={st.key} className="dd-showcase-state-card" data-state={st.key}>
                <SkydiveEmblem size={68} active animated state={st.key} />
                <strong>{st.label}</strong>
                <span>{st.detail}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="dd-showcase-section" aria-label="Five HUD visual states">
          <h2>5 HUD States</h2>
          <div className="dd-showcase-hud-strip">
            <div className="dd-showcase-hud-card" data-hud-state="idle">
              <span className="dd-showcase-label">Idle</span>
              <SkydiveEmblem size={48} active state="idle" />
            </div>
            <div className="dd-showcase-hud-card" data-hud-state="open">
              <span className="dd-showcase-label">Open</span>
              <SkydiveEmblem size={48} active state="idle" />
              <div className="dd-orb-pill dd-showcase-open-pill" data-orb-state="idle">
                <span className="dd-orb-pill-text">Ask DeepDive</span>
                <Mic size={12} aria-hidden="true" />
              </div>
            </div>
            <div className="dd-showcase-hud-card" data-hud-state="listening">
              <span className="dd-showcase-label">Listening</span>
              <SkydiveEmblem size={48} active animated state="listening" />
              <div className="dd-orb-pill" data-orb-state="listening" data-status="Listening">
                <span className="dd-mic-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
                <span className="dd-orb-pill-text">Listening</span>
                <span className="dd-stop-circle dd-pill-stop" aria-hidden="true">
                  <Square size={8} fill="currentColor" />
                </span>
              </div>
            </div>
            <div className="dd-showcase-hud-card" data-hud-state="acting">
              <span className="dd-showcase-label">Acting</span>
              <SkydiveEmblem size={48} active animated state="action" />
              <div className="dd-orb-pill" data-orb-state="action" data-status="Opening settings">
                <span className="dd-orb-pill-text">Opening settings</span>
                <span className="dd-stop-circle dd-pill-stop" aria-hidden="true">
                  <Square size={8} fill="currentColor" />
                </span>
              </div>
            </div>
            <div className="dd-showcase-hud-card" data-hud-state="reply">
              <span className="dd-showcase-label">Reply</span>
              <SkydiveEmblem size={48} active animated state="listening" />
              <div className="dd-orb-pill" data-orb-state="listening" data-status="Listening">
                <span className="dd-mic-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
                <span className="dd-orb-pill-text">Listening</span>
                <span className="dd-stop-circle dd-pill-stop" aria-hidden="true">
                  <Square size={8} fill="currentColor" />
                </span>
              </div>
              <div className="dd-showcase-reply-bubble">I can show you how.</div>
            </div>
          </div>
        </section>

        <section className="dd-showcase-section" aria-label="Control surfaces">
          <h2>Floating Capsule &amp; Expanded Bar</h2>
          <div className="dd-showcase-surfaces">
            <div className="dd-showcase-surface-card">
              <span className="dd-showcase-label">Collapsed Pill (248×96)</span>
              <div className="dd-showcase-collapsed-frame">
                <button type="button" className="dd-orb" data-orb-state="action" aria-label="DeepDive">
                  <SkydiveEmblem size={52} active animated state="action" />
                </button>
                <div className="dd-orb-pill" data-orb-state="action" data-status="Working">
                  <span className="dd-orb-pill-text">Working</span>
                  <span className="dd-pill-icon-btn" aria-hidden="true">
                    <Pause size={10} fill="currentColor" />
                  </span>
                  <span className="dd-stop-circle dd-pill-stop" aria-hidden="true">
                    <Square size={8} fill="currentColor" />
                  </span>
                </div>
              </div>
            </div>

            <div className="dd-showcase-surface-card dd-showcase-surface-wide">
              <span className="dd-showcase-label">Expanded Glass Bar (460×116)</span>
              <div className="dd-showcase-expanded-frame">
                <section className="deepdive" aria-label="DeepDive preview">
                  <header>
                    <SkydiveEmblem size={28} active animated state="model" />
                    <GripVertical size={13} className="dd-grip" />
                    <strong>DeepDive</strong>
                    <span role="status" className="dd-state-pill" data-phase="thinking" data-orb-state="model">Checking…</span>
                    <div className="dd-actions">
                      <span className="dd-showcase-action-icon" aria-hidden="true"><Settings2 size={14} /></span>
                      <span className="dd-showcase-action-icon" aria-hidden="true"><Eye size={13} /></span>
                      <span className="dd-showcase-action-icon" aria-hidden="true"><AudioLines size={13} /></span>
                      <span className="dd-stop-circle" aria-hidden="true">
                        <Square size={10} fill="currentColor" />
                      </span>
                      <span className="dd-showcase-action-icon" aria-hidden="true"><X size={15} /></span>
                    </div>
                  </header>
                  <footer className="dd-composer">
                    <textarea className="dd-composer-input" rows={1} readOnly value="" placeholder="Ask or give an instruction" aria-label="Preview input" />
                    <div className="dd-composer-controls">
                      <Mic size={15} />
                      <span className="dd-send" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 10 }}>
                        <ArrowUp size={15} />
                      </span>
                    </div>
                  </footer>
                </section>
              </div>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}

function readCalibrationPreviewParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('dd_calibrate') === '1';
  } catch {
    return false;
  }
}

function readCalibrationStepParam(): CalibrationStep {
  if (typeof window === 'undefined') return 'enroll_1';
  try {
    const step = new URLSearchParams(window.location.search).get('dd_calibrate_step');
    if (
      step === 'ambient' ||
      step === 'enroll_1' ||
      step === 'enroll_2' ||
      step === 'enroll_3' ||
      step === 'verify'
    ) {
      return step;
    }
    return 'enroll_1';
  } catch {
    return 'enroll_1';
  }
}

export interface AudioMeterSnapshot {
  systemAudioPeak: number;
  windowMaxPeak: number;
  commActive: boolean;
  echoCorr?: number;
  loopbackRms: number;
  echoDetected: boolean;
  fgHwnd: number;
  fgTitle: string;
}

const clampUnit = (v: unknown, fallback = 0): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.max(0, Math.min(1, n));
};

export async function queryAudioMeter(
  client: RuntimeApiClient,
  params?: { windowMs?: number; micEnvelope?: number[][] },
  unavailablePeak = 0,
): Promise<AudioMeterSnapshot> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const payload: Record<string, unknown> = {};
  if (typeof params?.windowMs === 'number' && Number.isFinite(params.windowMs) && params.windowMs > 0) {
    payload.window_ms = Math.round(params.windowMs);
  }
  if (Array.isArray(params?.micEnvelope) && params.micEnvelope.length > 0) {
    payload.mic_envelope = params.micEnvelope;
  }
  try {
    const res = await Promise.race([
      client.deepDive('audio_meter', payload),
      new Promise<null>((resolve) => {
        timerId = setTimeout(() => resolve(null), 150);
      }),
    ]);
    if (!res) {
      return {
        systemAudioPeak: unavailablePeak,
        windowMaxPeak: unavailablePeak,
        commActive: false,
        echoCorr: 0,
        loopbackRms: 0,
        echoDetected: false,
        fgHwnd: 0,
        fgTitle: '',
      };
    }
    const peak = clampUnit(res.system_audio_peak, unavailablePeak);
    const windowMax = clampUnit(res.window_max_peak, peak);
    const loopbackRms = clampUnit(res.loopback_window_rms, windowMax);
    const echoCorr =
      typeof res.echo_corr === 'number' && Number.isFinite(res.echo_corr)
        ? clampUnit(res.echo_corr, 0)
        : undefined;
    return {
      systemAudioPeak: peak,
      windowMaxPeak: windowMax,
      commActive: Boolean(res.comm_active),
      echoCorr,
      loopbackRms,
      echoDetected: Boolean(res.echo_detected),
      fgHwnd: typeof res.fg_hwnd === 'number' && Number.isFinite(res.fg_hwnd) ? res.fg_hwnd : 0,
      fgTitle: typeof res.fg_title === 'string' ? res.fg_title : '',
    };
  } catch {
    return {
      systemAudioPeak: unavailablePeak,
      windowMaxPeak: unavailablePeak,
      commActive: false,
      echoCorr: 0,
      loopbackRms: 0,
      echoDetected: false,
      fgHwnd: 0,
      fgTitle: '',
    };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

export async function querySystemAudioPeak(client: RuntimeApiClient, unavailable = 0): Promise<number> {
  const snap = await queryAudioMeter(client, undefined, unavailable);
  return snap.systemAudioPeak;
}

export async function evaluatePreUploadSpeakerGate(params: {
  client: RuntimeApiClient;
  pcm16kSamples?: Float32Array;
  micEnvelope?: number[][];
  durationMs?: number;
  profile: DeepDiveVoiceProfile | null;
  peakDuringSpeech?: number;
  unavailablePeak?: number;
  strictness?: 'off' | 'balanced' | 'strict';
}): Promise<SpeakerVerificationResult & { systemAudioPeak?: number; echoDetected?: boolean; fgHwnd?: number; fgTitle?: string }> {
  const { client, pcm16kSamples, durationMs, profile, unavailablePeak = 0, strictness = 'balanced' } = params;
  if (!pcm16kSamples || pcm16kSamples.length === 0) {
    return { accepted: true, score: 1, reason: 'ok' };
  }
  const micEnvelope = params.micEnvelope ?? extractEnvelope10ms(pcm16kSamples);
  const meterPromise = queryAudioMeter(
    client,
    { windowMs: durationMs ?? pcm16kSamples.length / 16, micEnvelope },
    unavailablePeak,
  );
  const features = extractVoiceFeatures(pcm16kSamples);
  const meter = await meterPromise;
  const systemAudioPeak = Math.max(params.peakDuringSpeech ?? 0, meter.systemAudioPeak);
  const windowMaxPeak = Math.max(params.peakDuringSpeech ?? 0, meter.windowMaxPeak);
  const verdict = verifySpeakerAgainstProfile(features, profile, {
    systemAudioPeak,
    windowMaxPeak,
    commActive: meter.commActive,
    echoCorr: meter.echoCorr,
    loopbackRms: meter.loopbackRms,
    durationMs,
    strictness,
  });
  if (meter.echoDetected && verdict.reason === 'ok') {
    return {
      ...verdict,
      accepted: false,
      score: 0,
      reason: 'pc_audio_echo',
      systemAudioPeak,
      echoDetected: true,
      fgHwnd: meter.fgHwnd,
      fgTitle: meter.fgTitle,
    };
  }
  return {
    ...verdict,
    systemAudioPeak,
    echoDetected: meter.echoDetected || verdict.reason === 'pc_audio_echo',
    fgHwnd: meter.fgHwnd,
    fgTitle: meter.fgTitle,
  };
}

export type VoiceTurnOutcome =
  | { kind: 'submitted'; state: DiveState }
  | { kind: 'noise' }
  | { kind: 'fatal'; reason: string }
  | { kind: 'error'; reason: string };

const isFatalVoiceReason = (reason?: string): boolean =>
  reason === 'login_401' ||
  reason === 'deepdive_limit' ||
  reason === 'quota_exceeded' ||
  reason === 'budget' ||
  reason === 'permission';

export async function runDeepDiveVoiceTurn(params: {
  client: RuntimeApiClient;
  id: string;
  lang: string;
  consent?: DiveConsent;
  wavBase64: string;
  packet?: {
    audio: string;
    format: string;
    vad_ms: number;
    gate_ms: number;
    encode_ms: number;
    prepare_ms?: number;
    ended_age_ms?: number;
    trailing_trim_ms?: number;
    skip_echo_check?: boolean;
    mic_envelope?: number[][];
  };
  durationMs?: number;
  hwnd: number;
  profile: string;
  signal?: AbortSignal;
  onAudioCount?: () => void;
  onTranscript?: (text: string) => void;
  onSubmitting?: () => void;
  onRefreshState?: (state: DiveState) => void;
  isCurrent?: () => boolean;
}): Promise<VoiceTurnOutcome> {
  const {
    client,
    id,
    lang,
    wavBase64,
    durationMs,
    hwnd,
    profile,
    signal,
    onAudioCount,
    onTranscript,
    onSubmitting,
    onRefreshState,
    isCurrent,
  } = params;
  const permissions = {
    voice_consent: params.consent?.microphone === true,
    screen_consent: !!params.consent,
    spoken_languages: params.consent?.languages,
  };
  let activeId = id;
  let refreshedStale = false;
  const current = () => !signal?.aborted && params.consent?.microphone === true && (!isCurrent || isCurrent());
  if (!current()) return { kind: 'noise' };

  const refreshTurnId = async (): Promise<string | null> => {
    if (refreshedStale || !current()) return null;
    refreshedStale = true;
    const status = await client.deepDive('status', {}, signal);
    if (!current()) return null;
    if (status?.id && status.id !== activeId && ['ready', 'done', 'verified', 'check'].includes(status.phase)) {
      activeId = status.id;
      onRefreshState?.(status);
      return status.id;
    }
    return null;
  };

  if (params.packet) {
    let next = await client.deepDive('voice_turn', {
      id: activeId, lang, hwnd, profile, ...params.packet, ...permissions, duration_ms: Math.round(durationMs ?? 0),
    }, signal);
    if (!current()) return {kind:'noise'};
    // Only a preflight rejection guarantees the clip did not reach STT.
    if (next.reason === 'stale_before_upload') {
      const freshId = await refreshTurnId();
      if (!current()) return { kind: 'noise' };
      if (freshId) {
        next = await client.deepDive('voice_turn', {
          id: freshId, lang, hwnd, profile, ...params.packet, ...permissions, duration_ms: Math.round(durationMs ?? 0),
        }, signal);
        if (!current()) return { kind: 'noise' };
      }
    }
    if (next.reason === 'noise') return {kind:'noise'};
    if (next.reason === 'stale' || next.reason === 'stale_before_upload') return {kind:'error',reason:'stale'};
    if (!next.id || next.phase === 'error') {
      const reason=next.reason || 'unverified';
      return isFatalVoiceReason(reason)?{kind:'fatal',reason}:{kind:'error',reason};
    }
    if(next.heard_text)onTranscript?.(next.heard_text);
    return {kind:'submitted',state:next};
  }

  let res = await client.deepDive('audio', { id: activeId, lang, audio: wavBase64, ...permissions }, signal);
  if (!current()) return { kind: 'noise' };
  if (res.reason === 'stale') {
    const freshId = await refreshTurnId();
    if (!current()) return { kind: 'noise' };
    if (freshId) {
      res = await client.deepDive('audio', { id: freshId, lang, audio: wavBase64, ...permissions }, signal);
      if (!current()) return { kind: 'noise' };
    }
  }
  if (res.text) {
    onAudioCount?.();
  }
  if (res.reason === 'limit_429') {
    return { kind: 'error', reason: 'limit_429' };
  }
  if (
    res.reason === 'login_401' ||
    res.reason === 'deepdive_limit' ||
    res.reason === 'quota_exceeded' ||
    res.reason === 'budget'
  ) {
    return { kind: 'fatal', reason: res.reason };
  }
  if (res.reason === 'stale') {
    return { kind: 'error', reason: 'stale' };
  }
  const cleanText = (res.text || '').trim();
  if (!cleanText || isNoiseTranscript(cleanText, durationMs)) {
    return { kind: 'noise' };
  }
  onTranscript?.(cleanText);
  if (!current()) return { kind: 'noise' };
  onSubmitting?.();
  if (!current()) return { kind: 'noise' };
  let started = await client.deepDive(
    'start',
    {
      ...permissions,
      id: activeId,
      text: cleanText,
      source: 'voice_auto',
      hwnd,
      profile,
    },
    signal,
  );
  if (!current()) return { kind: 'noise' };
  if (!started.id && started.reason === 'stale') {
    const freshId = await refreshTurnId();
    if (!current()) return { kind: 'noise' };
    if (freshId) {
      started = await client.deepDive(
        'start',
        {
          ...permissions,
          id: freshId,
          text: cleanText,
          source: 'voice_auto',
          hwnd,
          profile,
        },
        signal,
      );
      if (!current()) return { kind: 'noise' };
    }
  }
  if (!started.id) {
    const reason = started.reason || 'unverified';
    if (reason === 'limit_429') {
      return { kind: 'error', reason };
    }
    if (
      reason === 'login_401' ||
      reason === 'deepdive_limit' ||
      reason === 'quota_exceeded' ||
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
  initialCalibration?: boolean;
};

export function DeepDiveWindow(props: Props) {
  if (!props.initialState && !props.onClose && readShowcasePreviewParam()) {
    return <DeepDiveShowcaseBoard />;
  }
  return <DeepDiveWindowInner {...props} />;
}

function DeepDiveWindowInner({
  client: given,
  onClose,
  initialState,
  initialExpanded,
  initialHint = '',
  initialCalibration,
}: Props) {
  const { locale } = useI18n();
  const tr = (key: string) => labels[key]?.[locale === 'uz' ? 1 : locale === 'ru' ? 2 : 0] || '';
  // Never hide an unexpected backend error: known keys are localized, unknown strings are shown readably.
  const trNote = (key: string) => {
    if (!key || SILENT_NOTE_REASONS.has(key)) return '';
    const known = tr(key);
    if (known) return known;
    const readable = humanizeBackendNote(key);
    return readable ? `${tr('backend_error')}: ${readable}` : '';
  };
  const previewCalibrate = initialCalibration ?? readCalibrationPreviewParam();
  const [client, setClient] = useState(given);
  const [state, setState] = useState<DiveState>(initialState ?? { phase: 'connecting', id: '' });
  const [draft, setDraft] = useState('');
  const [fieldRows, setFieldRows] = useState(1);
  const [panelHeight, setPanelHeight] = useState<number | null>(null);
  const [toolbar, setToolbar] = useState(false);
  const [voice, setVoice] = useState('');
  const [heardText, setHeardText] = useState('');
  const [gateNotice, setGateNotice] = useState('');
  // Only language preferences persist. Reopening the assistant requires a new grant.
  const [consent, setConsent] = useState<DiveConsent | null>(null);
  // Opening the capsule grants no permissions. Ask only on a deliberate send
  // or microphone click, and never silently submit a draft after setup.
  const [setupOpen, setSetupOpen] = useState(false);
  const [micMuted, setMicMuted] = useState(!initialState);
  const [micGeneration, setMicGeneration] = useState(0);
  const [review, setReview] = useState('');
  const [hint, setHint] = useState(initialHint);
  const [visible, setVisible] = useState(!isTauriEnvironment() || !!onClose || !!initialState || previewCalibrate);
  const [sending, setSending] = useState(false);
  const [expanded, expand] = useState(previewCalibrate || (initialExpanded ?? true));
  const [location, relocate] = useState(0);
  const [mark, setMark] = useState<{ xy: [number, number]; physical: boolean } | null>(null);
  const [pulseClock, setPulseClock] = useState(() => Date.now());
  const [voiceProfile, setVoiceProfile] = useState<DeepDiveVoiceProfile | null>(null);
  const [calibrationOpen, setCalibrationOpen] = useState(previewCalibrate);
  const [calibrationStep, setCalibrationStep] = useState<CalibrationStep>(
    previewCalibrate ? readCalibrationStepParam() : 'idle',
  );
  const [calLevel, setCalLevel] = useState(0);
  const [calError, setCalError] = useState('');
  const [calDraftProfile, setCalDraftProfile] = useState<DeepDiveVoiceProfile | null>(null);
  const [calVerifyHeard, setCalVerifyHeard] = useState('');
  const [calMatchPct, setCalMatchPct] = useState<number | null>(null);
  const [calBusy, setCalBusy] = useState(false);
  const [captureVisible, setCaptureVisible] = useState(true);
  const [waitClock, setWaitClock] = useState(() => Date.now());

  const input = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  const lastSubmittedDraftRef = useRef('');
  const submitGuardRef = useRef<TurnSubmitGuard>({
    inFlight: false,
    lastText: '',
    lastSource: '',
    lastAtMs: 0,
  });
  const orbBtnRef = useRef<HTMLButtonElement>(null);
  const micLevelSmooth = useRef(0);
  const epoch = useRef(0);
  const micEpoch = useRef(0);
  const calEpoch = useRef(0);
  const mic = useRef<LiveVadController | null>(null);
  const calMic = useRef<LiveVadController | null>(null);
  const calAmbientRef = useRef(0.0025);
  const calFeat1Ref = useRef<VoiceClipFeatures | null>(null);
  const calFeat2Ref = useRef<VoiceClipFeatures | null>(null);
  const calFeat3Ref = useRef<VoiceClipFeatures | null>(null);
  const calSample3ClipRef = useRef<RecordedVoiceClip | null>(null);
  const voiceProfileRef = useRef<DeepDiveVoiceProfile | null>(null);
  const voiceProfileCheckedRef = useRef(false);
  const captureVisCheckedRef = useRef(false);
  const micStarting = useRef(false);
  const trackRetryTimer = useRef<number | undefined>(undefined);
  const gateNoticeTimer = useRef<number | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const audio = useRef<AbortController | null>(null);
  const [followUps] = useState(() => new DeepDiveFollowUps());
  const [queueVersion, setQueueVersion] = useState(0);
  useEffect(() => { followUps.clear(); }, [followUps,state.id]);
  const lastPointer = useRef<{ point: [number, number]; physical: boolean } | null>(null);
  const down = useRef<[number, number]>([0, 0]);
  const consentRef = useRef(consent);
  const micMutedRef = useRef(micMuted);
  const calibrationOpenRef = useRef(calibrationOpen);
  const clientRef = useRef(client);
  const visibleRef = useRef(visible);
  const stateIdRef = useRef(state.id);
  const sendingRef = useRef(sending);
  const voiceRef = useRef(voice);
  const fatalRef = useRef(false);
  const busy = activePhase(state.phase);
  const busyRef = useRef(busy);
  const phaseRef=useRef(state.phase);
  phaseRef.current=state.phase;
  const fatal = isFatalVoiceReason(hint) || isFatalVoiceReason(state.reason);

  consentRef.current = consent;
  clientRef.current = client;
  visibleRef.current = visible;
  stateIdRef.current = state.id;
  micMutedRef.current = micMuted;
  calibrationOpenRef.current = calibrationOpen;
  voiceProfileRef.current = voiceProfile;
  sendingRef.current = sending;
  voiceRef.current = voice;
  busyRef.current = busy;
  fatalRef.current = fatal;

  // Exchange only a bounded presentation state with the pet WebView.
  // No transcript, window identity, user audio or tool parameters leave this view.
  const companionMood = !visible || setupOpen ? '' :
    state.phase === 'approval' ? 'waiting' : state.phase === 'executing' ? 'working' :
    state.phase === 'thinking' || voice === 'audio' ? 'thinking' :
    state.phase === 'verified' || state.phase === 'done' ? 'happy' :
    !micMuted && voice === 'listening' ? 'listening' : '';
  const petChannel = useRef<BroadcastChannel | null>(null);
  const currentMood = useRef(companionMood);
  currentMood.current = companionMood;
  useEffect(() => {
    if (!isTauriEnvironment() || typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel('minis-pet-state');
    petChannel.current = ch;
    ch.onmessage = e => { if (e.data === 'query') ch.postMessage(currentMood.current); };
    return () => { ch.postMessage(''); ch.close(); petChannel.current = null; };
  }, []);
  useEffect(() => { petChannel.current?.postMessage(companionMood); }, [companionMood]);

  const setOrbMicLevel = (rms: number) => {
    const el = orbBtnRef.current;
    if (!el) return;
    const target = Math.max(0, Math.min(1, (rms - 0.0015) / 0.065));
    // Fast attack / slower release keeps the GPU waveform smooth instead of flickering per frame.
    const prev = micLevelSmooth.current;
    const next = target === 0 ? 0 : prev + (target - prev) * (target > prev ? 0.65 : 0.22);
    micLevelSmooth.current = next;
    const value = next.toFixed(3);
    el.style.setProperty('--dd-mic-level', value);
    // The pill / header waveform is a sibling of the orb button; share the level on the common parent.
    el.parentElement?.style.setProperty('--dd-mic-level', value);
  };

  const showTransientGateNotice = (reason: SpeakerVerificationResult['reason']) => {
    window.clearTimeout(gateNoticeTimer.current);
    const key =
      reason === 'pc_audio_echo'
        ? 'gate_echo'
        : reason === 'external_speaker'
          ? 'gate_external'
          : reason === 'system_audio_bleed'
            ? 'gate_bleed'
            : reason === 'non_speech'
              ? 'gate_non_speech'
              : 'gate_mismatch';
    setGateNotice(key);
    gateNoticeTimer.current = window.setTimeout(() => setGateNotice(''), 2600);
  };

  const syncTauriCaptureVisibility = async (next: boolean) => {
    if (!isTauriEnvironment()) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('set_capture_visibility', { visible: next });
    } catch {
      // Non-fatal on older desktop shells or preview hosts.
    }
  };

  const toggleCaptureVisibility = async () => {
    const next = !captureVisible;
    setCaptureVisible(next);
    void syncTauriCaptureVisibility(next);
    try {
      await clientRef.current?.deepDive('capture_visibility_set', { visible: next });
    } catch {
      // Local Tauri affinity already updated; runtime persistence retries on next toggle.
    }
  };

  const stopCalibrationMic = () => {
    calEpoch.current++;
    const current = calMic.current;
    calMic.current = null;
    void current?.stop();
    setCalLevel(0);
  };

  const setMicMutedSync = (next: boolean) => {
    micMutedRef.current = next;
    setMicMuted(next);
  };

  const stopMic = () => {
    followUps.clear();
    if (stateIdRef.current && (audio.current || voiceRef.current === 'audio')) {
      void clientRef.current?.deepDive('cancel_audio', { id: stateIdRef.current }).catch(() => setHint('unverified'));
    }
    micEpoch.current++;
    micStarting.current = false;
    setHint(current => current === 'stt_loading' ? '' : current);
    window.clearTimeout(timer.current);
    window.clearTimeout(trackRetryTimer.current);
    window.clearTimeout(gateNoticeTimer.current);
    audio.current?.abort();
    audio.current = null;
    const current = mic.current;
    mic.current = null;
    void current?.stop();
    setOrbMicLevel(0);
    voiceRef.current = '';
    setVoice('');
  };

  const reset = () => {
    lastPointer.current = null;
    epoch.current++;
    stopCalibrationMic();
    setCalibrationOpen(previewCalibrate);
    setCalibrationStep(previewCalibrate ? readCalibrationStepParam() : 'idle');
    setCalError('');
    setCalBusy(false);
    consentRef.current = null;
    setConsent(null);
    setSetupOpen(false);
    setMicMutedSync(true);
    expand(previewCalibrate || (initialExpanded ?? true));
    setToolbar(false);
    setMark(null);
    stopMic();
    setHeardText('');
    setGateNotice('');
    setReview('');
    setHint('');
    setDraft('');
    lastSubmittedDraftRef.current = '';
    submitGuardRef.current = { inFlight: false, lastText: '', lastSource: '', lastAtMs: 0 };
    isComposingRef.current = false;
    setSending(false);
    setState({ phase: 'connecting', id: '' });
  };

  // Sync studio theme (light / dark / system) on boot and live across standalone skydive WebView.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    applyDeepDiveTheme();
    const unsubStorage = subscribeThemeChanges(() => {});
    const onFocusOrVis = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      applyDeepDiveTheme();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocusOrVis);
    }
    document.addEventListener('visibilitychange', onFocusOrVis);
    let live = true;
    let unsubEvent: (() => void) | undefined;
    let unsubEventAlt: (() => void) | undefined;
    if (isTauriEnvironment()) {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          const extractTheme = (payload: unknown): unknown =>
            typeof payload === 'string'
              ? payload
              : payload && typeof payload === 'object' && 'theme' in payload
                ? (payload as { theme?: unknown }).theme
                : undefined;
          unsubEvent = await listen<unknown>('studio-theme-changed', (ev) => {
            if (live) applyDeepDiveTheme(extractTheme(ev.payload));
          });
          unsubEventAlt = await listen<unknown>('theme-changed', (ev) => {
            if (live) applyDeepDiveTheme(extractTheme(ev.payload));
          });
        })
        .catch(() => {});
    }
    return () => {
      live = false;
      unsubStorage();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocusOrVis);
      }
      document.removeEventListener('visibilitychange', onFocusOrVis);
      unsubEvent?.();
      unsubEventAlt?.();
    };
  }, [visible]);

  // Live countdown ticker while waiting on cooldown or showing an error with future cooldown_until_ms.
  const hasFutureCooldown =
    typeof state.cooldown_until_ms === 'number' &&
    Number.isFinite(state.cooldown_until_ms) &&
    state.cooldown_until_ms > waitClock;
  useEffect(() => {
    if (state.phase !== 'waiting' && !hasFutureCooldown) return;
    setWaitClock(Date.now());
    const id = window.setInterval(() => setWaitClock(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [state.phase, state.cooldown_until_ms, hasFutureCooldown]);

  // WebView2 initially lays out an expanding panel at the old, collapsed
  // width. Re-measure after native resize and font loading, including when
  // the text hasn't changed. Never let a wrapped placeholder add a row.
  useLayoutEffect(() => {
    const el = input.current;
    const panel = el?.closest('section');
    if (!el || !panel || !expanded || setupOpen) {
      setPanelHeight(null);
      return;
    }
    let pending = 0;
    const measure = () => {
      const savedScroll = el.scrollTop;
      el.style.overflowY = 'hidden';
      // The vertical gutter is a margin, so a scrolled field never shows
      // fragments of the preceding line in the top padding.
      el.style.height = '20px';
      const height = el.value ? el.scrollHeight : 20;
      const rows = Math.max(1, Math.min(4, Math.round(height / 20)));
      el.style.height = `${rows * 20}px`;
      el.style.overflowY = height > 81 ? 'auto' : 'hidden';
      el.scrollTop = savedScroll;
      setFieldRows(rows);
      const css = getComputedStyle(panel);
      const children = (Array.from(panel.children) as HTMLElement[]).filter(n => n.offsetHeight > 0);
      const content = children.reduce((sum,node) => sum + node.offsetHeight, 0);
      setPanelHeight(Math.ceil(content + parseFloat(css.paddingTop) + parseFloat(css.paddingBottom)
        + parseFloat(css.rowGap) * (children.length-1) + 2));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(measure);
    });
    for (const child of Array.from(panel.children)) observer.observe(child);
    observer.observe(el);
    return () => { observer.disconnect(); cancelAnimationFrame(pending); };
  }, [draft, expanded, setupOpen, state.phase, hint, gateNotice, heardText, calibrationOpen, voice, toolbar]);

  useEffect(() => {
    if (!expanded || setupOpen || !visible || calibrationOpen || !micMuted || busy || sending || toolbar) return;
    const field = input.current;
    if (!field) return;
    const focus = () => {
      // Respect Tab navigation and never focus the OS window from a poll.
      if (document.activeElement === document.body || document.activeElement === field) {
        field.focus({preventScroll:true});
      }
    };
    const frame = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(frame);
  }, [expanded, setupOpen, visible, calibrationOpen, micMuted, busy, sending, toolbar]);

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
        if (live) {
          if (e.payload.visible) applyDeepDiveTheme();
          setVisible(e.payload.visible);
        }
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
    if (sending || !visible || !client || !['thinking', 'executing', 'waiting'].includes(state.phase)) return;
    let live = true;
    const tag = epoch.current;
    let poll = 0;
    const pending = new AbortController();
    const revisionOf = (value: DiveState) => (value as DiveState & {revision?:number}).revision;
    let revision = revisionOf(state);
    const read = async () => {
      try {
        const r = await client.deepDive('status', {id:state.id,after_revision:revision},pending.signal);
        if (!live || tag !== epoch.current) return;
        if (r.id && r.id !== state.id) {
          stateIdRef.current = r.id;
          setState(r);
          return;
        }
        const next = revisionOf(r);
        if (next === undefined || next !== revision || r.phase !== state.phase) setState(r);
        revision = next;
        if (r.phase === state.phase) poll = window.setTimeout(read, next === undefined ? 110 : 16);
      } catch {
        if (!live || tag !== epoch.current) return;
        setHint('unverified');
        poll = window.setTimeout(read,800);
      }
    };
    void read();
    return () => {
      live = false;
      pending.abort();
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

  // Clear heard-text pill once the AI returns an answer or reaches a terminal phase.
  useEffect(() => {
    if (
      state.answer ||
      state.phase === 'done' ||
      state.phase === 'verified' ||
      state.phase === 'check' ||
      state.phase === 'error' ||
      state.phase === 'stopped'
    ) {
      setHeardText('');
    }
  }, [state.answer, state.phase]);

  // Load an existing profile only after the session microphone grant.
  useEffect(() => {
    if (!consent?.microphone || setupOpen || !visible || !client || voiceProfileCheckedRef.current) return;
    let live = true;
    void client
      .deepDive('voice_profile_get')
      .then((res) => {
        if (!live || voiceProfileCheckedRef.current) return;
        voiceProfileCheckedRef.current = true;
        const maybeProfile = (res as { profile?: unknown } | null)?.profile ?? null;
        if (isValidVoiceProfile(maybeProfile)) {
          voiceProfileRef.current = maybeProfile;
          setVoiceProfile(maybeProfile);
          const threshold = resolveVoiceStartThreshold(maybeProfile.startThreshold);
          mic.current?.setDynamicThresholds({
            startThreshold: threshold,
            continueThreshold: threshold * .52,
          });
        }
      })
      .catch(() => {
        if (live) setHint('unverified');
      });
    return () => { live = false; };
  }, [visible, client, consent, setupOpen]);

  // Load persisted screen-share / recording visibility (defaults to true) and sync Tauri affinity.
  useEffect(() => {
    if (initialState || onClose || !visible || !client || captureVisCheckedRef.current) return;
    captureVisCheckedRef.current = true;
    let live = true;
    void client
      .deepDive('capture_visibility_get')
      .then((res) => {
        if (!live) return;
        const vis = typeof res?.visible === 'boolean' ? res.visible : true;
        setCaptureVisible(vis);
        void syncTauriCaptureVisibility(vis);
      })
      .catch(() => {
        if (live) {
          setCaptureVisible(true);
          void syncTauriCaptureVisibility(true);
        }
      });
    return () => {
      live = false;
    };
  }, [initialState, onClose, visible, client]);

  const runCalibrationEnrollmentStep = async (
    step: 'enroll_1' | 'enroll_2' | 'enroll_3',
    myCalTag: number,
  ) => {
    setCalibrationStep(step);
    setCalError('');
    const baseStart = Math.max(0.0045, Math.min(0.015, calAmbientRef.current * 1.65));
    try {
      const ctrl = await startLiveVadCapture({
        oneTurn: true,
        silenceThreshold: baseStart,
        continueThreshold: baseStart * 0.52,
        minSpeechMs: 240,
        onLevel: (rms) => {
          if (calEpoch.current === myCalTag) {
            setCalLevel(Math.max(0, Math.min(1, (rms - 0.001) / 0.07)));
          }
        },
        onError: () => {
          if (calEpoch.current === myCalTag) {
            setCalError('repeat');
          }
        },
        onSpeechCommit: async (clip) => {
          if (calEpoch.current !== myCalTag) return;
          stopCalibrationMic();
          const postStopTag = calEpoch.current;
          const samples = clip.pcm16kSamples;
          if (!samples || samples.length < 800) {
            setCalError('repeat');
            return;
          }
          const features = extractVoiceFeatures(samples);
          if (step === 'enroll_1') {
            calFeat1Ref.current = features;
            const nextTag = ++calEpoch.current;
            void runCalibrationEnrollmentStep('enroll_2', nextTag);
            return;
          }
          if (step === 'enroll_2') {
            calFeat2Ref.current = features;
            const nextTag = ++calEpoch.current;
            void runCalibrationEnrollmentStep('enroll_3', nextTag);
            return;
          }
          calFeat3Ref.current = features;
          calSample3ClipRef.current = clip;
          const collected = [calFeat1Ref.current, calFeat2Ref.current, features].filter(
            (f): f is VoiceClipFeatures => Boolean(f),
          );
          const draftProfile = buildVoiceProfile(calAmbientRef.current, collected);
          setCalDraftProfile(draftProfile);
          const selfCheck = verifySpeakerAgainstProfile(features, draftProfile, { systemAudioPeak: 0 });
          setCalMatchPct(Math.round(selfCheck.score * 100));
          setCalibrationStep('verify');
          setCalVerifyHeard('');
          const activeClient = clientRef.current;
          if (activeClient) {
            setCalBusy(true);
            try {
              const activeConsent = consentRef.current;
              const stt = await activeClient.deepDive('audio', {
                id: stateIdRef.current || '',
                lang: activeConsent?.languages[0] ?? 'uz',
                spoken_languages: activeConsent?.languages,
                voice_consent: activeConsent?.microphone === true,
                audio: clip.wavBase64,
              });
              if (calEpoch.current === postStopTag) {
                setCalVerifyHeard(sanitizeDeepDiveDisplayText(stt?.text || ''));
              }
            } catch {
              if (calEpoch.current === postStopTag) {
                setCalVerifyHeard('');
              }
            } finally {
              if (calEpoch.current === postStopTag) {
                setCalBusy(false);
              }
            }
          }
        },
      });
      if (calEpoch.current !== myCalTag) {
        await ctrl.stop();
        return;
      }
      calMic.current = ctrl;
    } catch {
      if (calEpoch.current === myCalTag) {
        setCalError('permission');
      }
    }
  };

  const startCalibrationFlow = async () => {
    if (micStarting.current) return;
    if (!consentRef.current?.microphone || setupOpen || micMutedRef.current) {
      setSetupOpen(true);
      return;
    }
    stopCalibrationMic();
    pauseWarmMic();
    setCalibrationOpen(true);
    calibrationOpenRef.current = true;
    expand(true);
    setCalError('');
    setCalVerifyHeard('');
    setCalMatchPct(null);
    setCalDraftProfile(null);
    calFeat1Ref.current = null;
    calFeat2Ref.current = null;
    calFeat3Ref.current = null;
    calSample3ClipRef.current = null;
    setCalibrationStep('ambient');
    const myCalTag = calEpoch.current;
    try {
      const floor = await captureAmbientNoiseFloor(1500);
      if (calEpoch.current !== myCalTag) return;
      calAmbientRef.current = floor;
      await runCalibrationEnrollmentStep('enroll_1', myCalTag);
    } catch {
      if (calEpoch.current === myCalTag) {
        setCalError('permission');
      }
    }
  };

  const saveCalibrationProfile = async () => {
    if (!calDraftProfile) return;
    setCalBusy(true);
    try {
      if (clientRef.current) {
        await clientRef.current.deepDive('voice_profile_save', { profile: calDraftProfile });
      }
      voiceProfileRef.current = calDraftProfile;
      setVoiceProfile(calDraftProfile);
      mic.current?.setDynamicThresholds({
        startThreshold: calDraftProfile.startThreshold,
        continueThreshold: calDraftProfile.continueThreshold,
      });
      stopCalibrationMic();
      setCalibrationOpen(false);
      calibrationOpenRef.current = false;
      setCalibrationStep('idle');
      setCalError('');
      if (!busyRef.current && !isFatalVoiceReason(state.reason)) {
        expand(false);
      }
    } catch {
      setCalError('unverified');
    } finally {
      setCalBusy(false);
    }
  };

  const skipCalibration = () => {
    stopCalibrationMic();
    setCalibrationOpen(false);
    calibrationOpenRef.current = false;
    setCalibrationStep('idle');
    setCalError('');
  };

  const clearVoiceProfile = async () => {
    try {
      if (clientRef.current) {
        await clientRef.current.deepDive('voice_profile_clear');
      }
      voiceProfileRef.current = null;
      voiceProfileCheckedRef.current = true;
      setVoiceProfile(null);
      setState((prev) => ({ ...prev, has_voice_profile: false }));
    } catch {
      setHint('unverified');
    }
  };

  const close = async () => {
    reset();
    if (isTauriEnvironment() && !onClose) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('deepdive_surface', {
          expanded: false,
          text: '',
          heard_text: null,
          point: null,
          physical: false,
          follow: false,
          pulse: false,
          park_orb: false,
          has_approval: false,
          has_calibration: false,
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
    setOrbMicLevel(0);
    voiceRef.current = '';
    setVoice('');
  };

  const command = async (op: string, followUp?: string, opts?: { forceRetry?: boolean }) => {
    if (!client || (!state.id && op !== 'stop')) return;
    if (op === 'start' && !consent && !setupOpen && !sending && !followUp && draft.trim()) {
      openSetup();
      return;
    }
    if (op !== 'stop' && (sending || setupOpen || !consent)) return;
    const isStart = op === 'start';
    const rawText = (followUp ?? draft).trim();
    const source = followUp && !opts?.forceRetry ? 'voice_auto' : review ? 'voice_reviewed' : 'typed';
    if (isStart) {
      if (opts?.forceRetry) {
        submitGuardRef.current = { inFlight: false, lastText: '', lastSource: '', lastAtMs: 0 };
      }
      if (shouldDedupeTurnSubmit(submitGuardRef.current, rawText, source)) {
        return;
      }
      if (voiceRef.current === 'audio') {
        return;
      }
      submitGuardRef.current = {
        inFlight: true,
        lastText: rawText.toLowerCase().replace(/\s+/g, ' '),
        lastSource: source,
        lastAtMs: Date.now(),
      };
      lastSubmittedDraftRef.current = followUp ?? draft;
    }
    const tag = ++epoch.current;
    if (op === 'stop') {
      submitGuardRef.current.inFlight = false;
      followUps.clear();
      audio.current?.abort();
      audio.current = null;
    }
    if (op === 'stop') pauseWarmMic();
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
      setHeardText('');
      expand(false);
      setState((prev) => ({
        ...prev,
        answer: '',
        heard_text: '',
        annotation: null,
        annotations: [],
        ink: undefined,
        ai_cursor: null,
        click_at_ms: undefined,
        reason: '',
        retry_after_ms: null,
        cooldown_until_ms: null,
        error_code: null,
        cloud_trace_id: null,
        failing_provider: null,
        failing_model: null,
        retryable: null,
        attempt_count: null,
        proposal: undefined,
        phase: 'stopped',
        orb_state: 'idle',
        status_label: null,
      }));
    }
    if (op === 'start') {
      setMark(null);
      setHeardText('');
      setToolbar(false);
      if (source === 'voice_auto') expand(false);
      setState({
        ...state,
        answer: '',
        heard_text: '',
        annotation: null,
        annotations: [],
        ink: undefined,
        ai_cursor: null,
        click_at_ms: undefined,
        reason: '',
        retry_after_ms: null,
        cooldown_until_ms: null,
        error_code: null,
        cloud_trace_id: null,
        failing_provider: null,
        failing_model: null,
        retryable: null,
        attempt_count: null,
        proposal: undefined,
        phase: 'thinking',
        orb_state: 'model',
        status_label: 'Thinking',
      });
    }
    try {
      const payload = {
        id: state.id,
        screen_consent: !!consent,
        text: followUp ?? draft,
        source,
        voice_consent: consent?.microphone === true,
        hwnd: 0,
        profile: '',
      };
      const r = await client.deepDive(op, payload);
      if (epoch.current !== tag) return;
      if (!r.id) {
        setHint(r.reason || 'unverified');
        if (isStart && !followUp && lastSubmittedDraftRef.current) {
          setDraft((cur) => cur || lastSubmittedDraftRef.current);
          expand(true);
        }
        const status = await client.deepDive('status');
        if (tag === epoch.current) setState(status);
        return;
      }
      if (op === 'start' && !followUp) {
        if (r.phase === 'error') {
          setDraft((cur) => cur || lastSubmittedDraftRef.current);
          expand(true);
        } else {
          setDraft('');
          setReview('');
          if (source === 'typed' && activePhase(r.phase)) expand(false);
        }
      }
      setState(r);
    } catch (err) {
      if (epoch.current === tag) {
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed out|timeout/i.test(err.message));
        const errReason = isTimeout ? 'timeout' : 'unverified';
        setHint(errReason);
        if (isStart && !followUp && lastSubmittedDraftRef.current) {
          setDraft((cur) => cur || lastSubmittedDraftRef.current);
        }
        setState((prev) => ({
          ...prev,
          phase: 'error',
          orb_state: 'idle',
          status_label: null,
          reason: errReason,
        }));
        expand(true);
        void client
          .deepDive('status')
          .then((status) => {
            if (epoch.current === tag && status?.id) {
              stateIdRef.current = status.id;
              setState(status);
            }
          })
          .catch(() => {});
      }
    } finally {
      if (isStart && epoch.current === tag) submitGuardRef.current.inFlight = false;
      if (epoch.current === tag) setSending(false);
    }
  };

  useEffect(() => {
    if (!visible || setupOpen || micMuted || !consent?.microphone || fatal ||
        ['error', 'stopped', 'approval', 'paused'].includes(state.phase)) {
      if (state.phase !== 'paused') followUps.clear();
      return;
    }
    if (!client || !state.id || sending || busy || voice === 'audio' || calibrationOpen || draft || review) return;
    if (!followUps.hasPending()) return;
    let live = true;
    const tag = epoch.current;
    void client.deepDive('status').catch(() => null).then((fresh) => {
      if (!live || tag !== epoch.current || !fresh || fresh.id !== stateIdRef.current ||
          micMutedRef.current || !visibleRef.current || activePhase(fresh.phase) || fresh.phase === 'paused') return;
      const curCtx =
        fresh && (typeof fresh.fg_hwnd === 'number' || typeof fresh.fg_title === 'string')
          ? { hwnd: fresh.fg_hwnd ?? 0, title: fresh.fg_title ?? '' }
          : undefined;
      const { text: next, droppedForContext } = followUps.takeWithStatus(state.phase, curCtx);
      if (next) {
        void command('start', next);
      } else if (droppedForContext) {
        setHint('target_changed');
        expand(true);
      }
    });
    return () => {
      live = false;
    };
  }, [followUps, queueVersion, client, visible, setupOpen, micMuted, consent, fatal,
      state.id, state.phase, sending, busy, voice, calibrationOpen, draft, review]);

  const clearMemory = async () => {
    followUps.clear();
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
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !isComposingRef.current &&
        !e.repeat && visible && !document.querySelector('[role=listbox]')) {
        e.preventDefault();
        if (setupOpen) setSetupOpen(false);
        else void command('stop');
      }
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  });

  const scheduleMicRestart = () => {
    window.clearTimeout(trackRetryTimer.current);
    trackRetryTimer.current = window.setTimeout(() => {
      if (
        visibleRef.current &&
        clientRef.current &&
        stateIdRef.current &&
        !micMutedRef.current &&
        !calibrationOpenRef.current &&
        !fatalRef.current
      ) {
        setMicGeneration((n) => n + 1);
      }
    }, 450);
  };

  const startWarmMic = async () => {
    const activeClient = clientRef.current;
    const activeId = stateIdRef.current;
    if (
      !consent?.microphone || setupOpen ||
      !activeClient ||
      !visibleRef.current ||
      !activeId ||
      micMutedRef.current ||
      calibrationOpenRef.current ||
      fatalRef.current
    ) {
      return;
    }
    if (mic.current || micStarting.current) return;
    micStarting.current = true;
    const myMicEpoch = ++micEpoch.current;
    const stopWithFatal = (why: string) => {
      if (myMicEpoch === micEpoch.current) {
        stopMic();
        setHint(why);
      }
    };
    const activeProfile = voiceProfileRef.current;
    let speechPeak = 0;
    let phrase = 0;
    let beganDuringWork = false;
    let queueGate: Promise<void> = Promise.resolve();
    let pendingGates = 0;
    const alive=()=>myMicEpoch===micEpoch.current && !micMutedRef.current && !calibrationOpenRef.current && visibleRef.current && !fatalRef.current;
    const working=()=>busyRef.current || sendingRef.current || voiceRef.current==='audio';
    const threshold = resolveVoiceStartThreshold(activeProfile?.startThreshold);
    let committedSeq = 0;
    try {
      // Cloud STT is primary when online; prepare_stt is non-blocking/timeout-bounded.
      setHint('stt_loading');
      const prepAbort = new AbortController();
      const prepTimer = window.setTimeout(() => prepAbort.abort(), 12_000);
      const prepared = await activeClient.deepDive('prepare_stt', {
        voice_consent: true, spoken_languages: consent.languages,
      }, prepAbort.signal).catch(() => null).finally(() => window.clearTimeout(prepTimer));
      if (!alive()) return;
      if (prepared?.reason === 'permission' || prepared?.reason === 'stt_unavailable') {
        setMicMutedSync(true);
        stopWithFatal(prepared.reason);
        expand(true);
        return;
      }
      const localModelCached = Boolean(
        (prepared as any)?.local_cached ||
          (prepared as any)?.models_cached ||
          (prepared as any)?.engine === 'local',
      );
      setHint(current => current === 'stt_loading' ? '' : current);
      const ctrl = await startLiveVadCapture({
        oneTurn: false,
        silenceThreshold: threshold, continueThreshold:threshold*.52, minSpeechMs:220,
        localOnly: working,
        onSpeechStart:()=>{
          const seq=++phrase;
          speechPeak = 0;
          beganDuringWork = working();
          if (!beganDuringWork && phaseRef.current !== 'approval' && voiceRef.current !== 'audio') {
            voiceRef.current = 'listening';
            setVoice('listening');
          }
          void querySystemAudioPeak(activeClient).then(v=>{if(alive()&&seq===phrase)speechPeak=Math.max(speechPeak,v)});
        },
        onDiscard:()=>{if(alive())showTransientGateNotice('non_speech')},
        onLevel: (rms) => {
          if (working()) beganDuringWork = true;
          if (myMicEpoch === micEpoch.current) {
            setOrbMicLevel(rms);
          }
        },
        onError: () => {
          if (myMicEpoch === micEpoch.current) {
            setHint('repeat');
            expand(true);
          }
        },
        onTrackEnded: () => {
          if (myMicEpoch !== micEpoch.current) return;
          mic.current = null;
          setOrbMicLevel(0);
          voiceRef.current = '';
          setVoice('');
          if (!micMutedRef.current && !calibrationOpenRef.current && visibleRef.current && !fatalRef.current) {
            scheduleMicRestart();
          }
        },
        onSpeechCommit: async (clip) => {
          if (!alive() || phaseRef.current === 'approval') return;
          // If a job finishes mid-sentence, that sentence still needs the name.
          const background = beganDuringWork || working();
          const myCommit = ++committedSeq;
          const session = stateIdRef.current;
          setOrbMicLevel(0);
          const turnEpoch = epoch.current;
          const gateStart = performance.now();
          const micEnvelope = clip.pcm16kSamples ? extractEnvelope10ms(clip.pcm16kSamples) : undefined;
          if (background && pendingGates >= 3) return;
          const gate = evaluatePreUploadSpeakerGate({
            client: activeClient,
            pcm16kSamples: clip.pcm16kSamples,
            micEnvelope,
            durationMs: clip.durationMs,
            profile: voiceProfileRef.current,
            peakDuringSpeech: speechPeak,
            strictness: consentRef.current?.speakerStrictness ?? 'balanced',
          });
          // Preserve speech order when concurrent speaker checks resolve out of order.
          const previous = queueGate;
          if (background) {
            pendingGates++;
            queueGate = previous.then(() => gate).then(() => undefined, () => undefined);
          }
          const [verdict] = await Promise.all([gate, background ? previous : Promise.resolve()])
            .finally(() => { if (background) pendingGates--; });
          if (!alive() || session !== stateIdRef.current || turnEpoch !== epoch.current || phaseRef.current === 'approval') return;
          if (!verdict.accepted) {
            if (!background || verdict.reason !== 'non_speech') showTransientGateNotice(verdict.reason);
            if (!background && voiceRef.current === 'listening') {
              voiceRef.current = '';
              setVoice('');
            }
            return;
          }
          if (background || working()) {
            const grant = consentRef.current;
            if (!grant?.microphone || verdict.echoDetected) {
              if (verdict.echoDetected) showTransientGateNotice('pc_audio_echo');
              return;
            }
            const followUpContext =
              verdict.fgHwnd || verdict.fgTitle
                ? { hwnd: verdict.fgHwnd ?? 0, title: verdict.fgTitle ?? '' }
                : undefined;
            void followUps.listen(activeClient, {
              id: stateIdRef.current, voice_consent: true, spoken_languages: grant.languages,
              audio: clip.wavBase64, format: 'wav', duration_ms: Math.round(clip.durationMs ?? 0),
              mic_envelope: micEnvelope,
            }, () => setQueueVersion(v => v + 1), reason => {
              if (!alive()) return;
              if (reason === 'stt_unavailable') {
                // No local recognizer. Keep the running job and idle mic intact.
                window.clearTimeout(gateNoticeTimer.current);
                setGateNotice('gate_local');
                gateNoticeTimer.current = window.setTimeout(() => setGateNotice(''), 3000);
              } else if (isFatalVoiceReason(reason)) {
                setMicMutedSync(true);
                stopWithFatal(reason);
                expand(true);
              } else {
                setHint(reason);
                expand(true);
              }
            }, followUpContext);
            return;
          }
          if (myCommit !== committedSeq || session !== stateIdRef.current) return;
          const gate_ms = Math.round(performance.now() - gateStart);
          const ended_age_ms = Math.max(0, Math.round((clip.vadMs ?? 0) + gate_ms));
          voiceRef.current = 'audio';
          setVoice('audio');
          let nextPhaseAfterCommit = phaseRef.current;
          let turnFailed = false;
          const abort = new AbortController();
          audio.current = abort;
          try {
            const activeConsent = consentRef.current;
            const encStart = performance.now();
            // Preserve lossless 16 kHz WAV for cached local sherpa-onnx; compress to Ogg Opus for Cloud STT uploads.
            const encoded = localModelCached
              ? { audio: clip.wavBase64, format: 'wav' }
              : await compressVoiceClip(clip);
            const encode_ms = Math.round(performance.now() - encStart);
            const outcome = await runDeepDiveVoiceTurn({
              packet: {
                audio: encoded.audio,
                format: encoded.format,
                encode_ms,
                vad_ms: clip.vadMs ?? 0,
                gate_ms,
                ended_age_ms,
                trailing_trim_ms: Math.max(0, Math.round((clip as any).trailingTrimMs ?? 0)),
                skip_echo_check: Boolean(verdict.accepted && verdict.echoDetected === false && ended_age_ms < 900),
                prepare_ms: Math.round(performance.now() - gateStart),
                mic_envelope: micEnvelope,
              },
              client: activeClient,
              id: stateIdRef.current || activeId,
              lang: activeConsent?.languages[0] ?? 'uz',
              consent: activeConsent ?? undefined,
              wavBase64: clip.wavBase64,
              durationMs: clip.durationMs,
              hwnd: 0,
              profile: '',
              signal: abort.signal,
              isCurrent: () =>
                myMicEpoch === micEpoch.current &&
                turnEpoch === epoch.current &&
                !micMutedRef.current &&
                !calibrationOpenRef.current,
              onRefreshState: (refreshed) => {
                if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
                  stateIdRef.current = refreshed.id;
                  setState(refreshed);
                }
              },
              onAudioCount: () => setState((s) => ({ ...s, audio: (s.audio || 0) + 1 })),
              onTranscript: (text) => {
                if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
                  setHeardText(sanitizeDeepDiveDisplayText(text));
                }
              },
              onSubmitting: () => {
                if (submitGuardRef.current.inFlight || sendingRef.current) return;
                submitGuardRef.current = {
                  inFlight: true,
                  lastText: '',
                  lastSource: 'voice_auto',
                  lastAtMs: Date.now(),
                };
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
              stateIdRef.current=outcome.state.id;
              nextPhaseAfterCommit = outcome.state.phase;
              phaseRef.current = outcome.state.phase;
              busyRef.current = activePhase(outcome.state.phase);
              setState(outcome.state);
            } else if(outcome.kind==='noise'){
              showTransientGateNotice('non_speech');
            } else if (outcome.kind === 'fatal') {
              turnFailed = true;
              stopWithFatal(outcome.reason);
              expand(true);
              return;
            } else if (outcome.kind === 'error') {
              turnFailed = true;
              if (outcome.reason === 'stt_unavailable') {
                setMicMutedSync(true);
                stopWithFatal(outcome.reason);
                expand(true);
                return;
              }
              if (outcome.reason === 'pc_audio_echo' || outcome.reason === 'external_speaker') {
                showTransientGateNotice(outcome.reason);
                return;
              }
              setHint(outcome.reason);
              if (outcome.reason === 'stale') showTransientGateNotice('non_speech');
              else expand(true);
              const status = await activeClient.deepDive('status').catch(() => null);
              if (status && myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
                stateIdRef.current = status.id;
                nextPhaseAfterCommit = status.phase;
                phaseRef.current = status.phase;
                busyRef.current = activePhase(status.phase);
                setState(status);
              }
            }
          } catch (err) {
            turnFailed = true;
            if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current && !micMutedRef.current) {
              const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed out|timeout/i.test(err.message));
              const errReason = isTimeout ? 'timeout' : 'unverified';
              setHint(errReason);
              setState((prev) => ({
                ...prev,
                phase: 'error',
                orb_state: 'idle',
                status_label: null,
                reason: errReason,
              }));
              expand(true);
              void activeClient
                .deepDive('status')
                .then((status) => {
                  if (myMicEpoch === micEpoch.current && turnEpoch === epoch.current && status?.id) {
                    stateIdRef.current = status.id;
                    setState(status);
                  }
                })
                .catch(() => {});
            }
          } finally {
            const ownsRequest = audio.current === abort;
            if (ownsRequest) audio.current = null;
            if (ownsRequest && myMicEpoch === micEpoch.current && turnEpoch === epoch.current) {
              submitGuardRef.current.inFlight = false;
              sendingRef.current = false;
              setSending(false);
              if (
                mic.current &&
                !micMutedRef.current &&
                !calibrationOpenRef.current &&
                !fatalRef.current &&
                visibleRef.current
              ) {
                mic.current.setPaused(nextPhaseAfterCommit === 'approval');
              }
              if (
                mic.current &&
                !micMutedRef.current &&
                !calibrationOpenRef.current &&
                !turnFailed &&
                !busyRef.current &&
                !activePhase(nextPhaseAfterCommit) &&
                shouldShowIdleListening(nextPhaseAfterCommit, '', undefined) &&
                !fatalRef.current &&
                visibleRef.current
              ) {
                voiceRef.current = 'listening';
                setVoice('listening');
              } else if (voiceRef.current === 'audio' || voiceRef.current === 'listening') {
                voiceRef.current = '';
                setVoice('');
              }
            }
          }
        },
      });
      if (
        myMicEpoch !== micEpoch.current ||
        micMutedRef.current ||
        calibrationOpenRef.current ||
        !visibleRef.current ||
        fatalRef.current
      ) {
        await ctrl.stop();
        return;
      }
      if (voiceProfileRef.current) {
        ctrl.setDynamicThresholds({
          startThreshold: threshold,
          continueThreshold: threshold*.52,
        });
      }
      mic.current = ctrl;
      if (busyRef.current || sendingRef.current || voiceRef.current === 'audio') {
        ctrl.setPaused(phaseRef.current==='approval');
      } else {
        ctrl.setPaused(false);
        if (shouldShowIdleListening(phaseRef.current, '', undefined)) {
          voiceRef.current = 'listening';
          setVoice('listening');
        }
      }
    } catch {
      if (myMicEpoch !== micEpoch.current) return;
      setMicMutedSync(true);
      stopWithFatal('permission');
    } finally {
      if (myMicEpoch === micEpoch.current) {
        micStarting.current = false;
      }
    }
  };

  const openSetup = () => {
    stopCalibrationMic();
    stopMic();
    setMicMutedSync(true);
    setCalibrationOpen(false);
    setToolbar(false);
    setSetupOpen(true);
    expand(true);
  };

  const toggleVoiceMode = async () => {
    if (!consent?.microphone) {
      openSetup();
      return;
    }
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

  // Keep the granted microphone warm across turns. Never start it in setup.
  useEffect(() => {
    if (!consent?.microphone || setupOpen || !visible || !client || !state.id || micMuted || fatal || calibrationOpen) {
      if (!consent?.microphone || setupOpen || micMuted || fatal || !visible) {
        if (mic.current || micStarting.current || voiceRef.current) {
          stopMic();
        }
      } else if (calibrationOpen && mic.current && !mic.current.isPaused()) {
        pauseWarmMic();
      }
      return;
    }
    if (!mic.current) {
      void startWarmMic();
      return;
    }
    // A pending confirmation or paused session is never interrupted by ambient audio.
    const shouldPause = state.phase === 'approval' || state.phase === 'paused';
    if (shouldPause) {
      if (!mic.current.isPaused()) {
        mic.current.setPaused(true);
      }
      setOrbMicLevel(0);
      if (voice === 'listening') {
        voiceRef.current = '';
        setVoice('');
      }
    } else if (mic.current.isListening()) {
      mic.current.setPaused(false);
      const canShowIdleListening = shouldShowIdleListening(state.phase, hint, state.reason);
      if (busy || sending || voice === 'audio' || !canShowIdleListening) {
        if (voice === 'listening') {
          voiceRef.current = '';
          setVoice('');
        }
      } else if (voice !== 'listening') {
        voiceRef.current = 'listening';
        setVoice('listening');
      }
    } else {
      mic.current = null;
      scheduleMicRestart();
    }
  }, [visible, client, state.id, state.phase, state.reason, hint, busy, sending, voice, micMuted, fatal, calibrationOpen, micGeneration, setupOpen, consent]);

  const p = state.proposal;
  const isWaiting = state.phase === 'waiting';
  const waitCountdownSec = formatRetryCountdownSec(state.cooldown_until_ms, state.retry_after_ms, waitClock);
  const waitingLabel = waitCountdownSec > 0 ? `${tr('retrying_in')} ${waitCountdownSec}s` : tr('waiting');
  const errorCooldownSec =
    state.phase === 'error' ? formatRetryCountdownSec(state.cooldown_until_ms, null, waitClock) : 0;
  const ready = canSubmit(draft, review, voice === 'audio') && !!state.id && !busy && !sending;
  const note = hint || review || state.reason || (state.phase === 'error' && state.error_code ? state.error_code : '') || '';
  const activeHeardText = sanitizeDeepDiveDisplayText(heardText || state.heard_text || '');
  const formattedHeardText = activeHeardText ? `${tr('you_prefix')}${activeHeardText}` : '';
  const orbState = resolveOrbState(state.phase, voice, sending, state.orb_state);
  const statusPill =
    (isWaiting ? waitingLabel : '') ||
    (gateNotice ? tr(gateNotice + '_brief') : '') ||
    (hint === 'stt_loading' && !micMuted ? tr('stt_loading') : '') ||
    (voice === 'audio' ? tr('transcribing_pill') : '') ||
    resolveOrbStatusLabel(orbState, state.phase, voice, state.status_label);
  const noteText = isWaiting ? '' : trNote(note);
  const showNoteBanner = Boolean(!isWaiting && note && noteText && !calibrationOpen);
  const showRetryAction = Boolean(
    state.phase === 'error' &&
      !busy &&
      !sending &&
      errorCooldownSec === 0 &&
      (draft.trim() || lastSubmittedDraftRef.current.trim()) &&
      (!isFatalVoiceReason(note) || note === 'limit_429') &&
      note !== 'quota_exceeded' &&
      note !== 'provider_auth_failed' &&
      note !== 'unsupported_capability',
  );
  const providerMeta = [
    state.failing_provider ? (state.failing_model ? `${state.failing_provider} · ${state.failing_model}` : state.failing_provider) : '',
    state.cloud_trace_id ? `trace ${String(state.cloud_trace_id).slice(0, 12)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const multilineRows = expanded && !setupOpen ? fieldRows : computeComposerRows(draft);
  const showMicWave = orbState === 'listening' && !micMuted;
  const micWave = showMicWave ? (
    <span className="dd-mic-wave" data-testid="deepdive-mic-wave" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  ) : null;
  const suppressPointer = Boolean(state.suppress_overlay_pointer);
  const showConfirmedPulse = !suppressPointer && isFreshClickPulse(state.click_at_ms, pulseClock);
  const parkOrb = false;

  useEffect(() => {
    if (shouldAutoExpandForState(state.phase, state.reason, hint)) {
      expand(true);
    }
  }, [state.phase, state.reason, hint]);

  useEffect(() => {
    if (!visible || onClose || !isTauriEnvironment()) return;
    let live = true;
    const run = async () => {
      const { invoke } = await import('@tauri-apps/api/core');
      const hotspot = state.cursor_px;
      const aiPoint = hotspot ?? state.ai_cursor ?? state.ink ?? mark?.xy ?? state.annotation?.anchor ?? null;
      const answerText = sanitizeDeepDiveDisplayText(state.answer || state.annotation?.text || '');
      const hasAiCursor = Array.isArray(state.ai_cursor) && state.ai_cursor.length === 2;
      const isPhysical = hotspot ? true : hasAiCursor
        ? false
        : Boolean(state.annotation?.physical ?? (state.subject === 'physical' || mark?.physical));
      // Never display a fabricated target while idle or for a text-only reply.
      const showPointer = !suppressPointer && !setupOpen && !calibrationOpen && !!consent && !!aiPoint;
      if (showPointer && aiPoint) lastPointer.current = { point: aiPoint, physical: isPhysical };
      const pointer = showPointer ? lastPointer.current : null;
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
        expanded: setupOpen || expanded,
        text: answerText,
        heard_text: formattedHeardText || null,
        point: pointer?.point ?? aiPoint,
        physical: pointer?.physical ?? isPhysical,
        follow: showPointer,
        pulse: showConfirmedPulse,
        park_orb: parkOrb,
        has_approval: state.phase === 'approval',
        has_calibration: setupOpen || calibrationOpen,
        has_note: Boolean(isWaiting || showNoteBanner || formattedHeardText || (gateNotice && !calibrationOpen)),
        multiline_rows: multilineRows,
        desired_height: panelHeight,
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
    setupOpen,
    consent,
    calibrationOpen,
    formattedHeardText,
    state.phase,
    state.id,
    state.answer,
    state.heard_text,
    state.annotation,
    state.annotations,
    state.ai_cursor,
    state.cursor_px,
    state.ink,
    state.status_label,
    state.click_at_ms,
    state.action_seq,
    state.subject,
    mark,
    location,
    orbState,
    statusPill,
    isWaiting,
    showNoteBanner,
    gateNotice,
    multilineRows,
    panelHeight,
    parkOrb,
    showConfirmedPulse,
    suppressPointer,
    onClose,
  ]);

  if (setupOpen) {
    const setup = (
      <DeepDiveSetup
        locale={locale}
        initial={consent}
        hasVoiceProfile={Boolean(voiceProfile || state.has_voice_profile)}
        onClearVoiceProfile={clearVoiceProfile}
        onClose={() => setSetupOpen(false)}
        onAccept={choice => {
          consentRef.current = choice;
          setConsent(choice);
          setHint('');
          setSetupOpen(false);
          setMicMutedSync(!choice.microphone);
          expand(!choice.microphone || !!draft);
        }}
      />
    );
    return onClose ? <div className="dd-backdrop">{setup}</div> : setup;
  }

  const compact = !toolbar && !calibrationOpen && state.phase !== 'approval' &&
    !showNoteBanner && !isWaiting && !gateNotice && !formattedHeardText && !busy && !sending && state.phase !== 'paused';
  const orb = (
    <button
      ref={orbBtnRef}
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
        setToolbar(false);
        expand(next);
      }}
      title={expanded ? tr('minimize') : tr('ask_deepdive')}
    >
      <SkydiveEmblem size={expanded && !compact ? 30 : 54} active animated={orbState !== 'idle'} state={orbState} />
    </button>
  );

  const isPaused = state.phase === 'paused';
  const canPause = state.phase === 'executing' || state.phase === 'thinking';
  const showCollapsedStop = Boolean(
    busy ||
      showMicWave ||
      voice === 'audio' ||
      sending ||
      isPaused ||
      state.answer ||
      state.annotation ||
      (state.annotations?.length ?? 0) > 0,
  );

  if (!expanded && (!onClose || isTauriEnvironment())) {
    const showCollapsedNote = Boolean(!isWaiting && note && noteText && !calibrationOpen && note !== 'stt_loading');
    const pillLabel = statusPill || (isPaused ? tr('paused') : '');
    return (
      <div className="dd-float" data-testid="deepdive-window">
        {orb}
        {showCollapsedNote ? (
          <span
            className="dd-orb-pill dd-gate-notice dd-note"
            data-testid="deepdive-note"
            data-reason={note}
            role="status"
          >
            {noteText}
          </span>
        ) : (
          (pillLabel || showCollapsedStop) && (
            <div
              className={gateNotice ? 'dd-orb-pill dd-gate-notice' : 'dd-orb-pill'}
              data-testid="deepdive-orb-pill"
              data-orb-state={isPaused ? 'paused' : isWaiting ? 'waiting' : orbState}
              data-status={pillLabel || tr('ready')}
            >
              {micWave}
              <span className="dd-orb-pill-text">{pillLabel || tr('ready')}</span>
              {(canPause || isPaused) && (
                <button
                  type="button"
                  className="dd-pill-icon-btn"
                  data-testid="deepdive-pill-pause"
                  aria-label={isPaused ? tr('resume') : tr('pause')}
                  title={isPaused ? tr('resume') : tr('pause')}
                  onClick={(e) => {
                    e.stopPropagation();
                    void command(isPaused ? 'resume' : 'pause');
                  }}
                >
                  {isPaused ? <Play size={10} fill="currentColor" /> : <Pause size={10} fill="currentColor" />}
                </button>
              )}
              {showCollapsedStop && (
                <button
                  type="button"
                  className="dd-stop-circle dd-pill-stop"
                  data-testid="deepdive-pill-stop"
                  aria-label={isWaiting ? tr('cancel') : tr('stop')}
                  title={isWaiting ? tr('cancel') : tr('stop')}
                  onClick={(e) => {
                    e.stopPropagation();
                    void command('stop');
                  }}
                >
                  <Square size={8} fill="currentColor" />
                </button>
              )}
            </div>
          )
        )}
      </div>
    );
  }

  const showHeardInline = Boolean(formattedHeardText && !calibrationOpen && state.phase !== 'approval');
  const panelClasses = [
    'deepdive',
    compact ? 'dd-compact' : '',
    calibrationOpen ? 'has-calibration' : state.phase === 'approval' ? 'has-approval' : '',
    showHeardInline ? 'has-heard' : '',
    isWaiting ? 'has-waiting' : '',
    showNoteBanner ? 'has-note' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const panel = (
    <section
      className={panelClasses}
      aria-label="DeepDive"
      data-testid="deepdive-window"
      data-phase={state.phase}
      onKeyDown={e => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || isComposingRef.current || busy || sending || calibrationOpen || state.phase === 'approval') return;
        e.preventDefault();
        if (toolbar) setToolbar(false);
        else expand(false);
      }}
    >
      <header data-tauri-drag-region>
        {orb}
        <GripVertical size={13} className="dd-grip" />
        <strong>DeepDive</strong>
        <span
          role="status"
          className="dd-state-pill"
          data-testid="deepdive-state"
          data-phase={state.phase}
          data-orb-state={orbState}
        >
          {isWaiting ? waitingLabel : tr(voice || state.phase)}
        </span>
        {micWave}
        <div className="dd-actions">
          <button type="button" aria-label={tr('setup')} title={tr('setup')}
            disabled={busy || sending || voice === 'audio' || state.phase === 'approval'}
            onClick={openSetup}><Settings2 size={14}/></button>
          <button
            type="button"
            aria-label={captureVisible ? tr('capture_visible') : tr('capture_hidden')}
            title={captureVisible ? tr('capture_visible') : tr('capture_hidden')}
            data-testid="deepdive-capture-visibility"
            aria-pressed={captureVisible}
            onClick={() => void toggleCaptureVisibility()}
          >
            {captureVisible ? <Eye size={13} /> : <EyeOff size={13} />}
          </button>
          <button
            type="button"
            aria-label={tr('calibrate')}
            title={tr('calibrate')}
            data-testid="deepdive-calibrate"
            aria-pressed={calibrationOpen}
            disabled={busy || sending || voice === 'audio' || state.phase === 'approval'}
            onClick={() => {
              if (calibrationOpen) {
                skipCalibration();
              } else {
                void startCalibrationFlow();
              }
            }}
          >
            <AudioLines size={13} />
          </button>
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
          {(canPause || isPaused) && (
            <button
              type="button"
              aria-label={isPaused ? tr('resume') : tr('pause')}
              title={isPaused ? tr('resume') : tr('pause')}
              data-testid="deepdive-pause"
              onClick={() => void command(isPaused ? 'resume' : 'pause')}
            >
              {isPaused ? <Play size={12} fill="currentColor" /> : <Pause size={12} fill="currentColor" />}
            </button>
          )}
          <button
            type="button"
            className="dd-stop-circle"
            aria-label={tr('stop')}
            title={tr('stop')}
            data-testid="deepdive-stop"
            disabled={!busy && !isPaused && voice !== 'audio' && !sending && !state.answer && !state.annotation && !(state.annotations?.length) && !review && !heardText}
            onClick={() => void command('stop')}
          >
            <Square size={10} fill="currentColor" />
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

      {showHeardInline && (
        <div className="dd-heard-pill" data-testid="deepdive-heard-text" role="status">
          {formattedHeardText}
        </div>
      )}

      {!showHeardInline && gateNotice && !calibrationOpen && (
        <div className="dd-gate-note" data-testid="deepdive-gate-note" role="status">
          {tr(gateNotice)}
        </div>
      )}

      {isWaiting && !calibrationOpen && (
        <div
          className="dd-waiting-banner"
          data-testid="deepdive-waiting"
          role="status"
        >
          <div className="dd-waiting-copy">
            <strong>{waitingLabel}</strong>
            <small>{providerMeta || tr('waiting_retry_hint')}</small>
          </div>
          <button
            type="button"
            className="dd-cancel-wait"
            data-testid="deepdive-wait-cancel"
            onClick={() => void command('stop')}
          >
            {tr('cancel')}
          </button>
        </div>
      )}

      {showNoteBanner && (
        <div className="dd-note" data-testid="deepdive-note" data-reason={note} role="status">
          <div className="dd-note-copy">
            <span>{noteText}</span>
            {(errorCooldownSec > 0 || providerMeta) && (
              <span className="dd-note-meta">
                {[errorCooldownSec > 0 ? `${tr('retrying_in')} ${errorCooldownSec}s` : '', providerMeta]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </div>
          {showRetryAction && (
            <div className="dd-note-actions">
              <button
                type="button"
                className="dd-retry-btn"
                data-testid="deepdive-retry"
                onClick={() => {
                  const retryText = draft.trim() || lastSubmittedDraftRef.current.trim();
                  if (!retryText) return;
                  if (!draft.trim()) setDraft(retryText);
                  void command('start', retryText, { forceRetry: true });
                }}
              >
                {tr('retry')}
              </button>
            </div>
          )}
        </div>
      )}

      {calibrationOpen && (
        <div
          className="dd-calibration"
          data-testid="dd-calibration"
          data-step={calibrationStep}
        >
          <div className="dd-cal-head">
            <b>{tr('cal_title')}</b>
            <span className="dd-cal-steps" aria-hidden="true">
              <i className={calibrationStep === 'ambient' ? 'is-active' : calibrationStep !== 'idle' ? 'is-done' : ''} />
              <i className={calibrationStep === 'enroll_1' ? 'is-active' : calibrationStep === 'enroll_2' || calibrationStep === 'enroll_3' || calibrationStep === 'verify' ? 'is-done' : ''} />
              <i className={calibrationStep === 'enroll_2' ? 'is-active' : calibrationStep === 'enroll_3' || calibrationStep === 'verify' ? 'is-done' : ''} />
              <i className={calibrationStep === 'enroll_3' ? 'is-active' : calibrationStep === 'verify' ? 'is-done' : ''} />
              <i className={calibrationStep === 'verify' ? 'is-active' : ''} />
            </span>
          </div>

          {calibrationStep === 'idle' && (
            <div className="dd-cal-body">{tr('cal_ready_desc')}</div>
          )}

          {calibrationStep === 'ambient' && (
            <div className="dd-cal-body">{tr('cal_ambient')}</div>
          )}

          {(calibrationStep === 'enroll_1' || calibrationStep === 'enroll_2' || calibrationStep === 'enroll_3') && (
            <div className="dd-cal-body">
              <div className="dd-cal-label">
                {calibrationStep === 'enroll_1'
                  ? tr('cal_enroll_1_label')
                  : calibrationStep === 'enroll_2'
                    ? tr('cal_enroll_2_label')
                    : tr('cal_enroll_3_label')}
              </div>
              <div className="dd-cal-prompt" data-testid="dd-cal-prompt">
                “{calibrationStep === 'enroll_1'
                  ? tr('cal_prompt_1')
                  : calibrationStep === 'enroll_2'
                    ? tr('cal_prompt_2')
                    : tr('cal_prompt_3')}”
              </div>
              <div
                className="dd-cal-meter"
                aria-hidden="true"
                style={{ '--dd-cal-level': calLevel.toFixed(3) } as React.CSSProperties}
              >
                <span className="dd-cal-meter-fill" />
              </div>
            </div>
          )}

          {calibrationStep === 'verify' && (
            <div className="dd-cal-body">
              <div className="dd-cal-verify" data-testid="dd-cal-verify">
                {calBusy
                  ? tr('cal_testing')
                  : `${tr('cal_heard')}: «${calVerifyHeard || '—'}» · ${tr('cal_match')}: ${calMatchPct ?? 0}% · ${tr('cal_source_mic')}`}
              </div>
            </div>
          )}

          {calError && tr(calError) && (
            <div className="dd-cal-error" role="status">{tr(calError)}</div>
          )}

          <div className="dd-cal-actions">
            {calibrationStep === 'idle' && (
              <button
                type="button"
                className="dd-approve"
                data-testid="dd-cal-start"
                onClick={() => void startCalibrationFlow()}
              >
                {tr('cal_start')}
              </button>
            )}
            {calibrationStep === 'verify' && (
              <button
                type="button"
                className="dd-approve"
                data-testid="dd-cal-save"
                disabled={calBusy || !calDraftProfile}
                onClick={() => void saveCalibrationProfile()}
              >
                <Check size={13} />
                {tr('cal_save')}
              </button>
            )}
            {calibrationStep !== 'idle' && (
              <button
                type="button"
                className="dd-cancel"
                data-testid="dd-cal-retry"
                onClick={() => void startCalibrationFlow()}
              >
                {tr('cal_retry')}
              </button>
            )}
            <button
              type="button"
              className="dd-cancel"
              data-testid="dd-cal-skip"
              onClick={skipCalibration}
            >
              {tr('cal_skip')}
            </button>
          </div>
        </div>
      )}

      {!calibrationOpen && p && state.phase === 'approval' && (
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

      <footer className="dd-composer" lang={locale} data-long={draft.length > 21 || draft.includes('\n')}>
        <textarea
          rows={1}
          dir="auto"
          className="dd-composer-input"
          aria-label={tr('input')}
          placeholder={compact ? tr('ask_deepdive') : tr('input')}
          maxLength={4096}
          data-testid="deepdive-input"
          ref={input}
          value={draft}
          disabled={voice === 'audio'}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onBlur={() => { isComposingRef.current = false; }}
          onChange={(e) => {
            setDraft(e.target.value);
            if (review) setReview(e.target.value ? reviewSpeech(e.target.value) : '');
            setHint('');
          }}
          onKeyDown={(e) => {
            if (
              shouldSubmitComposerKey(
                {
                  key: e.key,
                  shiftKey: e.shiftKey,
                  isComposing: e.nativeEvent.isComposing,
                  keyCode: e.nativeEvent.keyCode,
                },
                isComposingRef.current,
              )
            ) {
              e.preventDefault();
              if (ready) void command('start');
            }
          }}
        />
        <div className="dd-composer-controls">
          <button type="button" className="dd-toolbar-toggle" data-testid="deepdive-controls"
            title={tr('controls')} aria-label={tr('controls')} aria-expanded={!compact}
            disabled={!!(calibrationOpen || showNoteBanner || busy || sending || isWaiting || state.phase === 'approval')}
            onClick={() => setToolbar(value => !value)}>
            <Ellipsis size={16} />
          </button>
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
            disabled={!state.id || calibrationOpen || (!consent?.microphone && (busy || sending))}
            onClick={() => void toggleVoiceMode()}
          >
            {micMuted && consent ? <MicOff size={16} /> : <Mic size={17} />}
          </button>
          <button
            type="button"
            className="dd-send"
            hidden={compact && !draft.trim()}
            data-testid="deepdive-send"
            aria-label={tr('send')}
            disabled={!ready}
            onClick={() => void command('start')}
          >
            <ArrowUp size={16} />
          </button>
        </div>
      </footer>
    </section>
  );

  return onClose ? <div className="dd-backdrop">{panel}</div> : panel;
}

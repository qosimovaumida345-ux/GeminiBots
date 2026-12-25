import React from 'react';
import { Check, Mic, Monitor, RotateCcw, X } from 'lucide-react';
import { SkydiveEmblem } from './SkydiveEmblem';

const languages = { uz: 'O‘zbekcha', ru: 'Русский', en: 'English' } as const;
type Language = keyof typeof languages;
const codes = Object.keys(languages) as Language[];
const storageKey = 'deepdive.spokenLanguages.v1';

export function spokenLanguages(): Language[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]');
    if (Array.isArray(saved)) {
      const known = codes.filter(code => saved.includes(code));
      if (known.length) return known.sort((a, b) => saved.indexOf(a) - saved.indexOf(b));
    }
  } catch { /* A private WebView may have storage disabled. */ }
  return ['uz'];
}

export type SpeakerStrictness = 'off' | 'balanced' | 'strict';
export type DiveConsent = { languages: Language[]; microphone: boolean; speakerStrictness?: SpeakerStrictness };
const strictnessStorageKey = 'deepdive.speakerStrictness.v1';

export function savedSpeakerStrictness(): SpeakerStrictness {
  try {
    const v = window.localStorage.getItem(strictnessStorageKey);
    if (v === 'off' || v === 'balanced' || v === 'strict') return v;
  } catch { /* ignore */ }
  return 'balanced';
}

export function selectPrimaryLanguage(code: Language): Language[] {
  return [code];
}

export function DeepDiveSetup({
  locale,
  initial,
  hasVoiceProfile = false,
  onClearVoiceProfile,
  onAccept,
  onClose,
}: {
  locale: string;
  initial: DiveConsent | null;
  hasVoiceProfile?: boolean;
  onClearVoiceProfile?: () => Promise<void> | void;
  onAccept: (choice: DiveConsent) => void;
  onClose: () => void;
}) {
  const [selected, select] = React.useState(() => initial?.languages ?? spokenLanguages());
  const [screen, allowScreen] = React.useState(Boolean(initial));
  const [mic, allowMic] = React.useState(initial?.microphone ?? false);
  const [strictness, setStrictness] = React.useState<SpeakerStrictness>(
    () => initial?.speakerStrictness ?? savedSpeakerStrictness(),
  );
  const t = (uz: string, en: string, ru: string) => locale === 'ru' ? ru : locale === 'en' ? en : uz;
  const primary = selected[0] ?? 'uz';
  return (
    <section className="deepdive has-calibration dd-setup" aria-label="DeepDive" data-testid="deepdive-setup">
      <header data-tauri-drag-region>
        <SkydiveEmblem size={24} active animated={false} state="idle" />
        <strong>{t('DeepDive sozlamalari', 'Set up DeepDive', 'Настройка DeepDive')}</strong>
        <div className="dd-actions">
          <button type="button" onClick={onClose} aria-label={t('Yopish', 'Close', 'Закрыть')}><X size={16}/></button>
        </div>
      </header>
      <div className="dd-setup-options">
        <div className="dd-language-row">
          <span>{t('Asosiy nutq tili', 'Primary spoken language', 'Основной язык речи')}</span>
          <div className="dd-language-chips" role="radiogroup" aria-label={t('Asosiy nutq tili', 'Primary spoken language', 'Основной язык речи')}>
            {codes.map(code => (
              <button
                key={code}
                type="button"
                role="radio"
                aria-checked={primary === code}
                data-testid={`dd-primary-lang-${code}`}
                onClick={() => select(selectPrimaryLanguage(code))}
              >
                {languages[code]}
              </button>
            ))}
          </div>
        </div>
        <div className="dd-language-row">
          <span>{t('Aralash nutq', 'Also spoken', 'Другие языки')}</span>
          <div className="dd-language-chips">
            {codes.filter(code => code !== primary).map(code => (
              <button key={code} type="button" aria-pressed={selected.includes(code)}
                onClick={() => select(selected.includes(code) ? selected.filter(v => v !== code) : [...selected, code])}>
                {selected.includes(code) && <Check size={12}/>}{languages[code]}
              </button>
            ))}
          </div>
        </div>
        <div className="dd-language-row">
          <span>{t('Ovoz filtri (alohida)', 'Speaker filter (separate)', 'Фильтр голоса (отдельно)')}</span>
          <div className="dd-language-chips" role="radiogroup" aria-label={t('Ovoz filtri', 'Speaker filter', 'Фильтр голоса')}>
            {(['off', 'balanced', 'strict'] as SpeakerStrictness[]).map(level => (
              <button
                key={level}
                type="button"
                role="radio"
                aria-checked={strictness === level}
                data-testid={`dd-speaker-strictness-${level}`}
                onClick={() => setStrictness(level)}
              >
                {level === 'off' ? t('O‘chiq', 'Off', 'Выкл') : level === 'balanced' ? t('O‘rta', 'Balanced', 'Средний') : t('Qattiq', 'Strict', 'Строгий')}
              </button>
            ))}
            {hasVoiceProfile && (
              <button
                type="button"
                className="dd-reset-voice-profile"
                data-testid="dd-reset-voice-profile"
                onClick={() => void onClearVoiceProfile?.()}
              >
                <RotateCcw size={12} />
                {t('Ovoz profilini o‘chirish', 'Reset voice profile', 'Сбросить профиль голоса')}
              </button>
            )}
          </div>
        </div>
        <label><input type="checkbox" data-testid="dd-consent-screen" checked={screen} onChange={e => allowScreen(e.target.checked)}/>
          <Monitor size={15}/>{t('Ekran kadrlarini AI’ga yuborishga ruxsat', 'Allow screen frames to be sent to AI', 'Разрешить отправку снимков экрана ИИ')}</label>
        <label><input type="checkbox" data-testid="dd-consent-mic" checked={mic} onChange={e => allowMic(e.target.checked)}/>
          <Mic size={15}/>{t('Mikrofon va nutqni AI’ga yuborishga ruxsat', 'Allow microphone and send speech to AI', 'Разрешить микрофон и отправку речи ИИ')}</label>
        <small>{t(
          'Ovoz filtri lokal evristika (nutqni tanishdan alohida) — xavfsizlik kafolati emas. Ruxsat shu sessiya uchun.',
          'Speaker filtering is a local acoustic heuristic (separate from speech recognition) — not a security guarantee. Session only.',
          'Фильтр голоса — локальная эвристика (отдельно от распознавания речи), не гарантия безопасности. Только на этот сеанс.'
        )}</small>
      </div>
      <button type="button" className="dd-setup-accept" data-testid="dd-setup-accept" disabled={!screen} onClick={() => {
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(selected));
          window.localStorage.setItem(strictnessStorageKey, strictness);
        } catch { /* Session only. */ }
        onAccept({ languages: selected, microphone: mic, speakerStrictness: strictness });
      }}>{mic ? t('Ovoz bilan boshlash', 'Start with voice', 'Начать с голосом')
        : t('Ovozsiz davom etish', 'Continue without voice', 'Продолжить без голоса')}</button>
    </section>
  );
}

import React, { useState } from 'react';
import { Check, Mic, Monitor, X } from 'lucide-react';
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

export type DiveConsent = { languages: Language[]; microphone: boolean };

export function selectPrimaryLanguage(code: Language): Language[] {
  return [code];
}

export function DeepDiveSetup({ locale, initial, onAccept, onClose }: {
  locale: string;
  initial: DiveConsent | null;
  onAccept: (choice: DiveConsent) => void;
  onClose: () => void;
}) {
  const [selected, select] = useState(() => initial?.languages ?? spokenLanguages());
  const [screen, allowScreen] = useState(Boolean(initial));
  const [mic, allowMic] = useState(initial?.microphone ?? false);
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
        <label><input type="checkbox" data-testid="dd-consent-screen" checked={screen} onChange={e => allowScreen(e.target.checked)}/>
          <Monitor size={15}/>{t('Ekran kadrlarini AI’ga yuborishga ruxsat', 'Allow screen frames to be sent to AI', 'Разрешить отправку снимков экрана ИИ')}</label>
        <label><input type="checkbox" data-testid="dd-consent-mic" checked={mic} onChange={e => allowMic(e.target.checked)}/>
          <Mic size={15}/>{t('Mikrofon va nutqni AI’ga yuborishga ruxsat', 'Allow microphone and send speech to AI', 'Разрешить микрофон и отправку речи ИИ')}</label>
        <small>{t('Ruxsat shu sessiya uchun. Mikrofon ixtiyoriy.', 'Session only. Microphone is optional.', 'Только на этот сеанс. Микрофон необязателен.')}</small>
      </div>
      <button type="button" className="dd-setup-accept" data-testid="dd-setup-accept" disabled={!screen} onClick={() => {
        try { window.localStorage.setItem(storageKey, JSON.stringify(selected)); } catch { /* Session only. */ }
        onAccept({ languages: selected, microphone: mic });
      }}>{mic ? t('Ovoz bilan boshlash', 'Start with voice', 'Начать с голосом')
        : t('Ovozsiz davom etish', 'Continue without voice', 'Продолжить без голоса')}</button>
    </section>
  );
}

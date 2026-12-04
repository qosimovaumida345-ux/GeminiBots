import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type StudioLocale = 'en' | 'uz' | 'ru';

export const LOCALE_STORAGE_KEY = 'gemini_bots_locale';

export const SUPPORTED_LOCALES: {
  id: StudioLocale;
  label: string;
  nativeLabel: string;
  flagCode: string;
}[] = [
  { id: 'en', label: 'English', nativeLabel: 'English', flagCode: 'EN' },
  { id: 'uz', label: 'Uzbek', nativeLabel: "O'zbekcha", flagCode: 'UZ' },
  { id: 'ru', label: 'Russian', nativeLabel: 'Русский', flagCode: 'RU' },
];

export function normalizeLocale(value: unknown): StudioLocale {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (raw === 'uz' || raw.startsWith('uz-') || raw.startsWith('uz_') || raw === 'uzbek') {
    return 'uz';
  }
  if (raw === 'ru' || raw.startsWith('ru-') || raw.startsWith('ru_') || raw === 'russian') {
    return 'ru';
  }
  return 'en';
}

export function resolveInitialLocaleSync(): StudioLocale {
  let detected: StudioLocale = 'en';
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
      if (saved) {
        detected = normalizeLocale(saved);
      }
    }
  } catch {
    detected = 'en';
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = detected;
    document.documentElement.dataset.locale = detected;
  }
  return detected;
}

export function persistLocaleSync(locale: StudioLocale): StudioLocale {
  const normalized = normalizeLocale(locale);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
    }
  } catch {}
  if (typeof document !== 'undefined') {
    document.documentElement.lang = normalized;
    document.documentElement.dataset.locale = normalized;
  }
  return normalized;
}

// Execute synchronously on module import so ReactDOM renders the active locale on frame 0 with zero English flash.
export const BOOT_LOCALE: StudioLocale = resolveInitialLocaleSync();

const EN_STRINGS = {
  'nav.newChat': 'New Chat',
  'nav.myBots': 'MY BOTS',
  'nav.botStudio': 'Bot Studio',
  'nav.models': 'Models',
  'nav.skillsMcp': 'Skills & MCP',
  'nav.schedules': 'Schedules',
  'nav.analytics': 'Analytics',
  'nav.settings': 'Settings',
  'nav.chats': 'Chats',
  'nav.active': 'Active',
  'nav.archived': 'Archived',
  'topbar.selectProject': 'Select Project Folder',
  'topbar.codeFiles': 'Code / Files',
  'topbar.browser': 'Browser',
  'topbar.privacy': 'Privacy',
  'topbar.privacyOn': 'Privacy On',
  'topbar.pet': 'Pet',
  'topbar.altX': 'Alt+X',
  'topbar.tools': 'Tools',
  'chat.heroTitle': 'What are we building?',
  'chat.heroSubtitle': 'Ask anything or open a project folder to run an autonomous coding agent.',
  'composer.placeholder': 'Ask anything, type /plan /goal /boost /swarm /council /nightshift /learn',
  'composer.attach': 'Attach',
  'composer.image': 'Image',
  'composer.cloud': 'Cloud',
  'composer.cloudSync': 'Sync Cloud',
  'composer.execute': 'Execute',
  'composer.planOnly': 'Plan Only',
  'composer.askEveryTime': 'Ask Every Time',
  'composer.autoApprove': 'Auto Approve',
  'composer.fullAccess': 'Full Access',
  'composer.send': 'Send',
  'composer.stop': 'Stop',
  'code.explorer': 'Explorer',
  'code.tabCode': 'Code',
  'code.tabDiff': 'Diff',
  'harness.tabOverview': 'Overview',
  'harness.tabHarness': 'Harness 2.0 & Self-Improve',
  'harness.runAudit': 'Run Self-Audit',
  'harness.helpful': 'Helpful',
  'harness.improve': 'Needs Fix',
  'code.tabPreview': 'Preview',
  'code.tabTools': 'Tools',
  'code.newFile': 'New file',
  'code.refresh': 'Refresh workspace',
  'code.selectFile': 'Select a file from Explorer',
  'code.noWorkspace': 'Open a project folder to inspect workspace files',
  'code.lines': 'lines',
  'code.edit': 'Edit',
  'code.save': 'Save',
  'code.cancel': 'Cancel',
  'code.copy': 'Copy',
  'code.copied': 'Copied',
  'code.wrap': 'Wrap',
  'code.action.reading': 'reading',
  'code.action.writing': 'writing',
  'code.action.editing': 'editing',
  'code.action.exploring': 'browsing',
  'image.generating': 'Generating image',
  'image.waiting': 'Waiting for model...',
  'image.generated': 'Generated image',
  'image.ready': 'Ready',
  'image.failed': 'Failed',
  'image.savedScratch': 'Saved in AppData scratch',
  'image.openFolder': 'Open folder',
  'image.fullscreen': 'Fullscreen',
  'image.close': 'Close',
  'project.modalTitle': 'Select Project Workspace Folder',
  'project.inputPlaceholder': 'Project folder path (e.g. C:\\Projects\\my-app)',
  'project.browse': 'Browse',
  'project.open': 'Open',
  'project.cancel': 'Cancel',
  'project.recent': 'Recent Projects',
  'project.remove': 'Remove from list',
  'project.empty': 'No saved projects yet.',
  'models.title': 'Models & Reasoning Capabilities',
  'models.subtitle': 'All Studio models run with max output capacity by default, inline brand routing, and native reasoning effort controls.',
  'models.vision': 'Vision',
  'models.maxOut': 'Max Output',
  'models.efforts': 'Reasoning Efforts',
  'models.activeDefault': 'Default',
  'models.setDefault': 'Set Default',
  'settings.languageTitle': 'Language / Til / Язык',
  'settings.languageDesc': 'Choose your interface language. Saved locally so the app launches directly in this language without flickering.',
  'settings.languageSavedRestartTitle': 'Restart Required',
  'settings.languageSavedRestartBody': 'Language preference has been saved locally. Restart Gemini Bots now so all windows (main app, desktop pet, and guides) launch directly in the selected language.',
  'settings.restartNow': 'Restart Now',
  'settings.restartLater': 'Later',
  'settings.chromeExtTitle': 'Chrome Inspector Extension',
  'settings.chromeExtDesc': 'Install the bundled Manifest V3 extension into Chrome so bots inspect live page DOM, HTML structure, styles, and console logs directly without Vision overhead.',
  'settings.chromeExtInstall': 'Install & Launch in Chrome',
  'settings.chromeExtExtractOnly': 'Prepare Extension Folder',
  'settings.chromeExtCopyPath': 'Copy Folder Path',
  'settings.chromeExtConnected': 'Connected',
  'settings.chromeExtWaiting': 'Waiting for Chrome extension heartbeat',
  'guide.annotateBadge': 'Alt+X Annotate',
  'guide.draw': 'Draw',
  'guide.circle': 'Circle',
  'guide.arrow': 'Arrow',
  'guide.box': 'Box',
  'guide.guideMe': 'Guide Me',
  'guide.sending': 'Sending...',
  'guide.placeholder': 'Circle area and ask (e.g. How to export in CapCut?)',
  'guide.step': 'Step',
  'guide.prev': 'Prev',
  'guide.next': 'Next',
  'guide.done': 'Done',
  'guide.manual': 'Manual',
} as const;

export type TranslationKey = keyof typeof EN_STRINGS;

const UZ_STRINGS: Record<TranslationKey, string> = {
  'nav.newChat': 'Yangi Chat',
  'nav.myBots': 'BOTLARIM',
  'nav.botStudio': 'Bot Studiyasi',
  'nav.models': 'Modellar',
  'nav.skillsMcp': 'Skillar & MCP',
  'nav.schedules': 'Jadvallar',
  'nav.analytics': 'Analitika',
  'nav.settings': 'Sozlamalar',
  'nav.chats': 'Chatlar',
  'nav.active': 'Faol',
  'nav.archived': 'Arxiv',
  'topbar.selectProject': 'Loyiha Papkasini Tanlash',
  'topbar.codeFiles': 'Kod / Fayllar',
  'topbar.browser': 'Brauzer',
  'topbar.privacy': 'Maxfiylik',
  'topbar.privacyOn': 'Maxfiylik Yoqilgan',
  'topbar.pet': 'Pet',
  'topbar.altX': 'Alt+X',
  'topbar.tools': 'Asboblar',
  'chat.heroTitle': 'Bugun nima quramiz?',
  'chat.heroSubtitle': 'Savol bering yoki avtonom kod yozuvchi agentni ishlatish uchun loyiha papkasini oching.',
  'composer.placeholder': 'Xohlagan narsani yozing: /plan /goal /boost /swarm /council /nightshift /learn',
  'composer.attach': 'Biriktirish',
  'composer.image': 'Rasm',
  'composer.cloud': 'Bulut',
  'composer.cloudSync': 'Bulutni sinxronlash',
  'composer.execute': 'Bajarish',
  'composer.planOnly': 'Faqat Reja',
  'composer.askEveryTime': 'Har Safar Sorash',
  'composer.autoApprove': 'Avto Tasdiq',
  'composer.fullAccess': 'Toliq Ruxsat',
  'composer.send': 'Yuborish',
  'composer.stop': 'Toxtatish',
  'code.explorer': 'Explorer',
  'code.tabCode': 'Kod',
  'code.tabDiff': 'Farqlar',
  'harness.tabOverview': 'Umumiy statistika',
  'harness.tabHarness': 'Harness 2.0 & Oʻz-oʻzini Rivojlantirish',
  'harness.runAudit': 'Oʻz-oʻzini Audit Qilish',
  'harness.helpful': 'Foydali',
  'harness.improve': 'Xato / Oʻrgatish',
  'code.tabPreview': 'Korish',
  'code.tabTools': 'Asboblar',
  'code.newFile': 'Yangi fayl',
  'code.refresh': 'Papkani yangilash',
  'code.selectFile': 'Explorer dan fayl tanlang',
  'code.noWorkspace': 'Fayllarni korish uchun loyiha papkasini oching',
  'code.lines': 'qator',
  'code.edit': 'Tahrirlash',
  'code.save': 'Saqlash',
  'code.cancel': 'Bekor qilish',
  'code.copy': 'Nusxa olish',
  'code.copied': 'Nusxa olindi',
  'code.wrap': 'Qatorni orash',
  'code.action.reading': 'oqimoqda',
  'code.action.writing': 'yozmoqda',
  'code.action.editing': 'tahrirlamoqda',
  'code.action.exploring': 'kormoqda',
  'image.generating': 'Rasm yaratilmoqda',
  'image.waiting': 'Model kutilmoqda...',
  'image.generated': 'Rasm tayyor',
  'image.ready': 'Tayyor',
  'image.failed': 'Xatolik',
  'image.savedScratch': 'AppData scratch papkasiga saqlandi',
  'image.openFolder': 'Papkani ochish',
  'image.fullscreen': 'Kattalashtirish',
  'image.close': 'Yopish',
  'project.modalTitle': 'Loyiha Papkasini Tanlash',
  'project.inputPlaceholder': 'Loyiha papkasi yoli (masalan: C:\\Projects\\my-app)',
  'project.browse': 'Tanlash',
  'project.open': 'Ochish',
  'project.cancel': 'Bekor qilish',
  'project.recent': 'Oxirgi Loyihalar',
  'project.remove': 'Royxatdan ochirish',
  'project.empty': 'Hozircha saqlangan loyihalar yoq.',
  'models.title': 'Modellar va Mantiq Imkoniyatlari',
  'models.subtitle': 'Barcha modellar sukut boyicha maksimal chiqish hajmi, brend logotipi va toliq reasoning effort darajalari bilan ishlaydi.',
  'models.vision': 'Korish (Vision)',
  'models.maxOut': 'Maks Chiqish',
  'models.efforts': 'Mantiq Darajalari',
  'models.activeDefault': 'Asosiy',
  'models.setDefault': 'Asosiy Qilish',
  'settings.languageTitle': 'Til / Language / Язык',
  'settings.languageDesc': 'Interfeys tilini tanlang. Tanlov localda saqlanadi va keyingi safar ilova togridan-togri shu tilda ochiladi.',
  'settings.languageSavedRestartTitle': 'Qayta Ishga Tushirish Kerak',
  'settings.languageSavedRestartBody': 'Til sozlamasi saqlandi. Barcha oynalar (asosiy ilova, pet va ekran qollanmasi) darhol tanlangan tilda ochilishi uchun ilovani qayta ishga tushiring.',
  'settings.restartNow': 'Hozir Qayta Ishga Tushirish',
  'settings.restartLater': 'Keyinroq',
  'settings.chromeExtTitle': 'Chrome Inspector Kengaytmasi',
  'settings.chromeExtDesc': 'Botlar sayt DOM, HTML va CSS kodini Vision ishlatmasdan togridan-togri korishi uchun Chrome kengaytmasini ornating.',
  'settings.chromeExtInstall': 'Chrome da Ochish va Ornatish',
  'settings.chromeExtExtractOnly': 'Kengaytma Papkasini Tayyorlash',
  'settings.chromeExtCopyPath': 'Yolni Nusxalash',
  'settings.chromeExtConnected': 'Ulangan',
  'settings.chromeExtWaiting': 'Chrome kengaytmasi signali kutilmoqda',
  'guide.annotateBadge': 'Alt+X Belgilash',
  'guide.draw': 'Chizish',
  'guide.circle': 'Doira',
  'guide.arrow': 'Strelka',
  'guide.box': 'Tortburchak',
  'guide.guideMe': 'Tushuntir',
  'guide.sending': 'Yuborilmoqda...',
  'guide.placeholder': 'Ekrandagi kerakli joyni belgilang va sorang (masalan: CapCut da qanday export qilaman?)...',
  'guide.step': 'Qadam',
  'guide.prev': 'Orqaga',
  'guide.next': 'Keyingisi',
  'guide.done': 'Tayyor',
  'guide.manual': 'Qolda',
};

const RU_STRINGS: Record<TranslationKey, string> = {
  'nav.newChat': 'Новый чат',
  'nav.myBots': 'МОИ БОТЫ',
  'nav.botStudio': 'Студия ботов',
  'nav.models': 'Модели',
  'nav.skillsMcp': 'Навыки и MCP',
  'nav.schedules': 'Расписания',
  'nav.analytics': 'Аналитика',
  'nav.settings': 'Настройки',
  'nav.chats': 'Чаты',
  'nav.active': 'Активные',
  'nav.archived': 'Архив',
  'topbar.selectProject': 'Выбрать папку проекта',
  'topbar.codeFiles': 'Код / Файлы',
  'topbar.browser': 'Браузер',
  'topbar.privacy': 'Приватность',
  'topbar.privacyOn': 'Приватность вкл.',
  'topbar.pet': 'Питомец',
  'topbar.altX': 'Alt+X',
  'topbar.tools': 'Инструменты',
  'chat.heroTitle': 'Что будем создавать?',
  'chat.heroSubtitle': 'Задайте вопрос или откройте папку проекта для запуска автономного агента.',
  'composer.placeholder': 'Напишите задачу или /plan /goal /boost /swarm /council /nightshift /learn',
  'composer.attach': 'Файл',
  'composer.image': 'Изображение',
  'composer.cloud': 'Облако',
  'composer.cloudSync': 'Синхронизация',
  'composer.execute': 'Выполнение',
  'composer.planOnly': 'Только план',
  'composer.askEveryTime': 'Спрашивать всегда',
  'composer.autoApprove': 'Авто-одобрение',
  'composer.fullAccess': 'Полный доступ',
  'composer.send': 'Отправить',
  'composer.stop': 'Остановить',
  'code.explorer': 'Проводник',
  'code.tabCode': 'Код',
  'code.tabDiff': 'Изменения',
  'harness.tabOverview': 'Обзор',
  'harness.tabHarness': 'Harness 2.0 и Самообучение',
  'harness.runAudit': 'Самоаудит',
  'harness.helpful': 'Полезно',
  'harness.improve': 'Исправить / Запомнить',
  'code.tabPreview': 'Просмотр',
  'code.tabTools': 'Инструменты',
  'code.newFile': 'Новый файл',
  'code.refresh': 'Обновить',
  'code.selectFile': 'Выберите файл в проводнике',
  'code.noWorkspace': 'Откройте папку проекта для просмотра файлов',
  'code.lines': 'строк',
  'code.edit': 'Изменить',
  'code.save': 'Сохранить',
  'code.cancel': 'Отмена',
  'code.copy': 'Копировать',
  'code.copied': 'Скопировано',
  'code.wrap': 'Перенос',
  'code.action.reading': 'читает',
  'code.action.writing': 'пишет',
  'code.action.editing': 'правит',
  'code.action.exploring': 'смотрит',
  'image.generating': 'Генерация изображения',
  'image.waiting': 'Ожидание ответа модели...',
  'image.generated': 'Изображение готово',
  'image.ready': 'Готово',
  'image.failed': 'Ошибка',
  'image.savedScratch': 'Сохранено в AppData scratch',
  'image.openFolder': 'Открыть папку',
  'image.fullscreen': 'На весь экран',
  'image.close': 'Закрыть',
  'project.modalTitle': 'Выбор папки проекта',
  'project.inputPlaceholder': 'Путь к папке проекта (напр. C:\\Projects\\my-app)',
  'project.browse': 'Обзор',
  'project.open': 'Открыть',
  'project.cancel': 'Отмена',
  'project.recent': 'Недавние проекты',
  'project.remove': 'Удалить из списка',
  'project.empty': 'Сохранённых проектов пока нет.',
  'models.title': 'Модели и режимы мышления',
  'models.subtitle': 'Все модели настроены на максимальный вывод по умолчанию с логотипами брендов и уровнями рассуждения.',
  'models.vision': 'Зрение (Vision)',
  'models.maxOut': 'Макс. вывод',
  'models.efforts': 'Уровни мышления',
  'models.activeDefault': 'По умолчанию',
  'models.setDefault': 'Сделать основной',
  'settings.languageTitle': 'Язык / Language / Til',
  'settings.languageDesc': 'Выберите язык интерфейса. Настройка сохраняется локально — приложение сразу открывается на выбранном языке.',
  'settings.languageSavedRestartTitle': 'Требуется перезапуск',
  'settings.languageSavedRestartBody': 'Язык сохранён локально. Перезапустите Gemini Bots, чтобы все окна сразу открылись на выбранном языке.',
  'settings.restartNow': 'Перезапустить сейчас',
  'settings.restartLater': 'Позже',
  'settings.chromeExtTitle': 'Расширение Chrome Inspector',
  'settings.chromeExtDesc': 'Установите встроенное расширение Chrome (Manifest V3), чтобы боты напрямую читали DOM, HTML и стили сайта без Vision.',
  'settings.chromeExtInstall': 'Установить и открыть в Chrome',
  'settings.chromeExtExtractOnly': 'Подготовить папку расширения',
  'settings.chromeExtCopyPath': 'Копировать путь',
  'settings.chromeExtConnected': 'Подключено',
  'settings.chromeExtWaiting': 'Ожидание сигнала от расширения Chrome',
  'guide.annotateBadge': 'Alt+X Разметка',
  'guide.draw': 'Кисть',
  'guide.circle': 'Круг',
  'guide.arrow': 'Стрелка',
  'guide.box': 'Рамка',
  'guide.guideMe': 'Подскажи',
  'guide.sending': 'Отправка...',
  'guide.placeholder': 'Обведите нужную область и спросите (напр.: Как экспортировать в CapCut?)...',
  'guide.step': 'Шаг',
  'guide.prev': 'Назад',
  'guide.next': 'Далее',
  'guide.done': 'Готово',
  'guide.manual': 'Вручную',
};

const DICTIONARIES: Record<StudioLocale, Record<TranslationKey, string>> = {
  en: EN_STRINGS,
  uz: UZ_STRINGS,
  ru: RU_STRINGS,
};

interface I18nContextValue {
  locale: StudioLocale;
  setLocale: (next: StudioLocale) => void;
  t: (key: TranslationKey, fallback?: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: BOOT_LOCALE,
  setLocale: () => {},
  t: (key, fallback) => EN_STRINGS[key] || fallback || key,
});

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<StudioLocale>(() => resolveInitialLocaleSync());

  const setLocale = useCallback((next: StudioLocale) => {
    const normalized = persistLocaleSync(next);
    setLocaleState(normalized);
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
      document.documentElement.dataset.locale = locale;
    }
  }, [locale]);

  const t = useCallback(
    (key: TranslationKey, fallback?: string) => {
      return DICTIONARIES[locale]?.[key] || EN_STRINGS[key] || fallback || key;
    },
    [locale],
  );

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function translate(locale: StudioLocale, key: TranslationKey, fallback?: string): string {
  return DICTIONARIES[locale]?.[key] || EN_STRINGS[key] || fallback || key;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

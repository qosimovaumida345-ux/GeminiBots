export type StudioThemePref = 'light' | 'dark' | 'system';
export type ResolvedStudioTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'gemini_bots_theme';
export const THEME_CHANGED_EVENT = 'theme-changed';
export const DEFAULT_THEME_PREF: StudioThemePref = 'light';

export interface ThemeChangedPayload {
  theme: StudioThemePref;
  resolved: ResolvedStudioTheme;
}

function isTauriRuntime(): boolean {
  try {
    return typeof window !== 'undefined' && Boolean((window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
  } catch {
    return false;
  }
}

function emitThemeChanged(theme: StudioThemePref, resolved: ResolvedStudioTheme): void {
  if (!isTauriRuntime()) return;
  void import('@tauri-apps/api/event')
    .then(({ emit }) => emit<ThemeChangedPayload>(THEME_CHANGED_EVENT, { theme, resolved }))
    .catch(() => {
      // Ignore event broadcast errors when Tauri event bridge is unavailable.
    });
}

export function normalizeThemePref(raw: unknown): StudioThemePref {
  if (raw === 'dark' || raw === 'system' || raw === 'light') return raw;
  return DEFAULT_THEME_PREF;
}

export function readStoredTheme(): StudioThemePref {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return normalizeThemePref(window.localStorage.getItem(THEME_STORAGE_KEY));
    }
    if (typeof localStorage !== 'undefined') {
      return normalizeThemePref(localStorage.getItem(THEME_STORAGE_KEY));
    }
  } catch {
    // Ignore storage access errors in restricted WebViews.
  }
  return DEFAULT_THEME_PREF;
}

export function resolveTheme(pref: StudioThemePref): ResolvedStudioTheme {
  if (pref === 'dark') return 'dark';
  if (pref === 'light') return 'light';
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    ) {
      return 'dark';
    }
  } catch {
    // Fallback to light.
  }
  return 'light';
}

export function applyThemeToDocument(pref: StudioThemePref): ResolvedStudioTheme {
  const resolved = resolveTheme(pref);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-pref', pref);
  }
  return resolved;
}

export function persistTheme(pref: StudioThemePref): ResolvedStudioTheme {
  const normalized = normalizeThemePref(pref);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, normalized);
    } else if (typeof localStorage !== 'undefined') {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage write errors.
  }
  const resolved = applyThemeToDocument(normalized);
  emitThemeChanged(normalized, resolved);
  return resolved;
}

export function subscribeThemeChanges(
  onChange: (pref: StudioThemePref, resolved: ResolvedStudioTheme) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handleStorage = (ev: StorageEvent) => {
    if (ev.key !== THEME_STORAGE_KEY && ev.key !== null) return;
    const pref = normalizeThemePref(ev.newValue ?? readStoredTheme());
    const resolved = applyThemeToDocument(pref);
    onChange(pref, resolved);
  };
  const mql =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  const handleMedia = () => {
    const pref = readStoredTheme();
    if (pref !== 'system') return;
    const resolved = applyThemeToDocument(pref);
    onChange(pref, resolved);
  };
  window.addEventListener('storage', handleStorage);
  if (mql) {
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleMedia);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handleMedia);
    }
  }
  let disposed = false;
  let unlistenTauri: (() => void) | undefined;
  if (isTauriRuntime()) {
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<ThemeChangedPayload>(THEME_CHANGED_EVENT, (ev) => {
          if (disposed) return;
          const nextPref = normalizeThemePref(ev.payload?.theme ?? readStoredTheme());
          const curPref =
            typeof document !== 'undefined'
              ? document.documentElement?.getAttribute('data-theme-pref')
              : null;
          const curResolved =
            typeof document !== 'undefined'
              ? document.documentElement?.getAttribute('data-theme')
              : null;
          const nextResolved = applyThemeToDocument(nextPref);
          if (curPref === nextPref && curResolved === nextResolved) return;
          onChange(nextPref, nextResolved);
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlistenTauri = fn;
      })
      .catch(() => {
        // Ignore Tauri listener errors in restricted environments.
      });
  }
  return () => {
    disposed = true;
    unlistenTauri?.();
    window.removeEventListener('storage', handleStorage);
    if (mql) {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', handleMedia);
      } else if (typeof mql.removeListener === 'function') {
        mql.removeListener(handleMedia);
      }
    }
  };
}

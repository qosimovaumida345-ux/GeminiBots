import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/source-serif-4/400.css';
import './styles/studio.css';
import { applyThemeToDocument, readStoredTheme, subscribeThemeChanges } from './lib/theme';
import { I18nProvider } from './lib/i18n';
import { App } from './App';

if (typeof document !== 'undefined') {
  applyThemeToDocument(readStoredTheme());
  subscribeThemeChanges(() => {});
}

const PetCompanion = lazy(() =>
  import('./components/PetCompanion').then((m) => ({ default: m.PetCompanion })),
);
const DeepDiveOverlay = lazy(() =>
  import('./components/DeepDiveOverlay').then((m) => ({ default: m.DeepDiveOverlay })),
);
const ComputerOverlay = lazy(() =>
  import('./components/ComputerOverlay').then((m) => ({ default: m.ComputerOverlay })),
);
const ScreenAnnotateOverlay = lazy(() =>
  import('./components/ScreenAnnotateOverlay').then((m) => ({ default: m.ScreenAnnotateOverlay })),
);
const ScreenGuideOverlay = lazy(() =>
  import('./components/ScreenGuideOverlay').then((m) => ({ default: m.ScreenGuideOverlay })),
);
const DeepDiveWindow = lazy(() =>
  import('./components/DeepDiveWindow').then((m) => ({ default: m.DeepDiveWindow })),
);

const windowParam =
  typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('window')
    : null;

if (typeof document !== 'undefined') {
  if (windowParam === 'pet') {
    document.documentElement.classList.add('pet-window-mode');
  } else if (windowParam === 'computer-overlay') {
    document.documentElement.classList.add('overlay-window-mode');
  } else if (windowParam === 'screen-annotate') {
    document.documentElement.classList.add('screen-annotate-mode');
  } else if (windowParam === 'screen-guide-highlight') {
    document.documentElement.classList.add('screen-guide-highlight-mode');
  } else if (windowParam === 'screen-guide-hud') {
    document.documentElement.classList.add('screen-guide-hud-mode');
  } else if (windowParam === 'skydive') {
    document.documentElement.classList.add('skydive-window-mode');
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      <Suspense fallback={null}>
        {windowParam === 'pet' ? (
          <PetCompanion />
        ) : windowParam === 'computer-overlay' ? (
          <>
            <ComputerOverlay />
            <DeepDiveOverlay />
          </>
        ) : windowParam === 'screen-annotate' ? (
          <ScreenAnnotateOverlay />
        ) : windowParam === 'screen-guide-highlight' ? (
          <ScreenGuideOverlay mode="highlight" />
        ) : windowParam === 'screen-guide-hud' ? (
          <ScreenGuideOverlay mode="hud" />
        ) : windowParam === 'skydive' ? (
          <DeepDiveWindow />
        ) : (
          <App />
        )}
      </Suspense>
    </I18nProvider>
  </React.StrictMode>,
);

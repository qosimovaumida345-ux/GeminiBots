import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/source-serif-4/400.css';
import './styles/studio.css';
import { I18nProvider } from './lib/i18n';
import { App } from './App';
import { PetCompanion } from './components/PetCompanion';
import { ComputerOverlay } from './components/ComputerOverlay';
import { ScreenAnnotateOverlay } from './components/ScreenAnnotateOverlay';
import { ScreenGuideOverlay } from './components/ScreenGuideOverlay';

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
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      {windowParam === 'pet' ? (
        <PetCompanion />
      ) : windowParam === 'computer-overlay' ? (
        <ComputerOverlay />
      ) : windowParam === 'screen-annotate' ? (
        <ScreenAnnotateOverlay />
      ) : windowParam === 'screen-guide-highlight' ? (
        <ScreenGuideOverlay mode="highlight" />
      ) : windowParam === 'screen-guide-hud' ? (
        <ScreenGuideOverlay mode="hud" />
      ) : (
        <App />
      )}
    </I18nProvider>
  </React.StrictMode>,
);

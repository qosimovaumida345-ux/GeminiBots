import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/source-serif-4/400.css';
import './styles/studio.css';
import { App } from './App';
import { PetCompanion } from './components/PetCompanion';
import { ComputerOverlay } from './components/ComputerOverlay';

const windowParam =
  typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('window')
    : null;

if (typeof document !== 'undefined') {
  if (windowParam === 'pet') {
    document.documentElement.classList.add('pet-window-mode');
  } else if (windowParam === 'computer-overlay') {
    document.documentElement.classList.add('overlay-window-mode');
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {windowParam === 'pet' ? (
      <PetCompanion />
    ) : windowParam === 'computer-overlay' ? (
      <ComputerOverlay />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);

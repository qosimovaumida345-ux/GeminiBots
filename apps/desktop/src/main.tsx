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

const isPetWindow =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('window') === 'pet';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isPetWindow ? <PetCompanion /> : <App />}
  </React.StrictMode>,
);

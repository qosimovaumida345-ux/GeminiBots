import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeepDiveSetup } from '../src/components/DeepDiveSetup';
import {
  DeepDiveWindow,
  humanizeBackendNote,
  isSustainedCutInSpeech,
  MIC_CUTIN_MIN_SAMPLES,
  resolveVoiceStartThreshold,
} from '../src/components/DeepDiveWindow';
import { I18nProvider } from '../src/lib/i18n';

describe('DeepDiveWindow v1.5.9 voice resilience, waveform & error visibility', () => {
  it('uses calibrated startThreshold in [0.0045, 0.018] without clamping down to 0.0055', () => {
    expect(resolveVoiceStartThreshold(undefined)).toBe(0.0065);
    expect(resolveVoiceStartThreshold(null)).toBe(0.0065);
    expect(resolveVoiceStartThreshold(0.002)).toBe(0.0045);
    expect(resolveVoiceStartThreshold(0.0092)).toBe(0.0092);
    expect(resolveVoiceStartThreshold(0.014)).toBe(0.014);
    expect(resolveVoiceStartThreshold(0.05)).toBe(0.018);
  });

  it('requires sustained >= 420ms clearly voiced speech before cut-in barge-in cancels a turn', () => {
    const threshold = 0.008;
    const tooShort = new Float32Array(MIC_CUTIN_MIN_SAMPLES - 1).fill(0.05);
    expect(isSustainedCutInSpeech(tooShort, threshold)).toBe(false);

    const tooQuiet = new Float32Array(MIC_CUTIN_MIN_SAMPLES).fill(threshold * 1.2);
    expect(isSustainedCutInSpeech(tooQuiet, threshold)).toBe(false);

    const sustainedLoud = new Float32Array(MIC_CUTIN_MIN_SAMPLES).fill(threshold * 1.6);
    expect(isSustainedCutInSpeech(sustainedLoud, threshold)).toBe(true);
  });

  it('guards committed utterances with committedSeq and fails open on meter RPC timeout', () => {
    const winSrc = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    expect(winSrc).toContain('let committedSeq = 0;');
    expect(winSrc).toMatch(/const\s+myCommit\s*=\s*\+\+committedSeq;/);
    expect(winSrc).toContain('myCommit !== committedSeq');
    expect(winSrc).not.toContain('number !== phrase');
    expect(winSrc).not.toContain('unavailablePeak: 1');
    expect(winSrc).toContain('unavailablePeak: 0');
    expect(winSrc).toContain('isSustainedCutInSpeech(samples,threshold)');
  });

  it('renders the 5-bar GPU mic waveform when listening and hides it when idle', () => {
    const listeningHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-wave', phase: 'listening', orb_state: 'listening' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(listeningHtml).toContain('data-testid="deepdive-mic-wave"');
    expect(listeningHtml.split('<i').length - 1).toBe(5);

    const idleHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-idle', phase: 'ready', orb_state: 'idle' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(idleHtml).not.toContain('data-testid="deepdive-mic-wave"');
  });

  it('shows unexpected backend error strings readably instead of swallowing them', () => {
    expect(humanizeBackendNote('stt_upstream_timeout')).toBe('Stt upstream timeout');
    const errHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-err', phase: 'ready', reason: 'stt_upstream_timeout' }}
          initialExpanded={true}
        />
      </I18nProvider>,
    );
    expect(errHtml).toContain('data-testid="deepdive-note"');
    expect(errHtml).toContain('Stt upstream timeout');

    // Benign internal state reasons remain hidden.
    const noiseHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-noise', phase: 'ready', reason: 'noise' }}
          initialExpanded={true}
        />
      </I18nProvider>,
    );
    expect(noiseHtml).not.toContain('data-testid="deepdive-note"');
  });

  it('renders DeepDiveSetup without native select and enforces screen consent before accept', () => {
    const setupHtml = renderToStaticMarkup(
      <DeepDiveSetup locale="en" initial={null} onAccept={() => {}} onClose={() => {}} />,
    );
    expect(setupHtml).toContain('data-testid="deepdive-setup"');
    expect(setupHtml).not.toContain('<select');
    expect(setupHtml).toContain('role="radiogroup"');
    expect(setupHtml).toContain('data-testid="dd-primary-lang-uz"');
    expect(setupHtml).toContain('data-testid="dd-primary-lang-ru"');
    expect(setupHtml).toContain('data-testid="dd-primary-lang-en"');
    expect(setupHtml).toContain('aria-checked="true" data-testid="dd-primary-lang-uz"');
    expect(setupHtml).toContain('aria-checked="false" data-testid="dd-primary-lang-ru"');
    expect(setupHtml).toContain('aria-checked="false" data-testid="dd-primary-lang-en"');
    expect(setupHtml).toContain('aria-pressed="false"');
    expect(setupHtml).toContain('data-testid="dd-consent-screen"');
    expect(setupHtml).toContain('data-testid="dd-consent-mic"');
    expect(setupHtml).toMatch(/data-testid="dd-setup-accept"[^>]*disabled=""/);

    const grantedHtml = renderToStaticMarkup(
      <DeepDiveSetup
        locale="uz"
        initial={{ languages: ['ru', 'en'], microphone: true }}
        onAccept={() => {}}
        onClose={() => {}}
      />,
    );
    expect(grantedHtml).toContain('aria-checked="true" data-testid="dd-primary-lang-ru"');
    expect(grantedHtml).toMatch(/aria-pressed="true"[^>]*>.*English/);
    expect(grantedHtml).not.toMatch(/data-testid="dd-setup-accept"[^>]*disabled=""/);
  });

  it('renders DeepDiveSetup by default when DeepDiveWindow opens without initialState', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow />
      </I18nProvider>,
    );
    expect(html).toContain('data-testid="deepdive-setup"');
    expect(html).not.toContain('<select');
    expect(html).toContain('data-testid="dd-consent-screen"');
    expect(html).toContain('data-testid="dd-consent-mic"');
    expect(html).toMatch(/data-testid="dd-setup-accept"[^>]*disabled=""/);
  });
});

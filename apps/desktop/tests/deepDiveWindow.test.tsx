import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeepDiveSetup, selectPrimaryLanguage } from '../src/components/DeepDiveSetup';
import {
  DeepDiveWindow,
  humanizeBackendNote,
  resolveVoiceStartThreshold,
  shouldAutoExpandForState,
  shouldShowIdleListening,
} from '../src/components/DeepDiveWindow';
import { I18nProvider } from '../src/lib/i18n';

describe('DeepDiveWindow v1.5.9 voice resilience, waveform & error visibility', () => {
  it('uses calibrated v1.7.4 anti-click startThreshold in [0.0055, 0.018] with 0.009 default', () => {
    expect(resolveVoiceStartThreshold(undefined)).toBe(0.009);
    expect(resolveVoiceStartThreshold(null)).toBe(0.009);
    expect(resolveVoiceStartThreshold(0.002)).toBe(0.0055);
    expect(resolveVoiceStartThreshold(0.0092)).toBe(0.0092);
    expect(resolveVoiceStartThreshold(0.014)).toBe(0.014);
    expect(resolveVoiceStartThreshold(0.05)).toBe(0.018);
  });

  it('keeps the active job running and checks the final clip before routing background speech', () => {
    const src = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    expect(src).not.toContain("deepDive('interrupt'");
    expect(src).not.toContain('onSpeechEvidence:');
    expect(src).toContain('const background = beganDuringWork || working()');
    expect(src.indexOf('const verdict = await gate;')).toBeLessThan(src.indexOf('followUps.listen('));
    expect(src).toContain('follow: showPointer');
    expect(src).toContain('lastPointer.current');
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

  it('opens a muted editable capsule and requests consent only on deliberate use', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow />
      </I18nProvider>,
    );
    expect(html).not.toContain('data-testid="deepdive-setup"');
    expect(html).toContain('dd-compact');
    expect(html).toContain('data-testid="deepdive-input"');
    expect(html).toMatch(/data-testid="deepdive-mic"[^>]*data-muted="true"/);
    expect(html).toMatch(/<button[^>]*hidden=""[^>]*data-testid="deepdive-send"/);
  });

  it('clears secondary languages when switching primary language in DeepDiveSetup', () => {
    expect(selectPrimaryLanguage('en')).toEqual(['en']);
    expect(selectPrimaryLanguage('uz')).toEqual(['uz']);
    expect(selectPrimaryLanguage('ru')).toEqual(['ru']);
    const setupSrc = readFileSync('src/components/DeepDiveSetup.tsx', 'utf8');
    expect(setupSrc).toContain('select(selectPrimaryLanguage(code))');
    expect(setupSrc).not.toContain('[code, ...selected.filter(v => v !== code)]');
  });

  it('never masks error/check/verified/done/stopped behind Listening and shows collapsed error note', () => {
    expect(shouldShowIdleListening('ready', '', '')).toBe(true);
    expect(shouldShowIdleListening('listening', 'stt_loading', '')).toBe(true);
    for (const phase of ['error', 'check', 'verified', 'done', 'stopped', 'approval', 'thinking', 'executing']) {
      expect(shouldShowIdleListening(phase, '', '')).toBe(false);
    }
    for (const reason of ['timeout', 'provider_unavailable', 'unverified', 'clarify', 'max_steps', 'target_changed', 'stt_unavailable']) {
      expect(shouldShowIdleListening('ready', reason, '')).toBe(false);
      expect(shouldShowIdleListening('ready', '', reason)).toBe(false);
      expect(shouldAutoExpandForState('ready', reason, '')).toBe(true);
      expect(shouldAutoExpandForState('ready', '', reason)).toBe(true);
    }
    expect(shouldAutoExpandForState('error', '', '')).toBe(true);
    expect(shouldAutoExpandForState('ready', 'observed', '')).toBe(false);

    // Collapsed pill must surface error/timeout note instead of swallowing it.
    const collapsedErr = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-col-err', phase: 'error', reason: 'timeout' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(collapsedErr).toContain('data-testid="deepdive-note"');
    expect(collapsedErr).toContain('data-reason="timeout"');
    expect(collapsedErr).toContain('timed out');
    expect(collapsedErr).not.toContain('Listening');
  });

  it('unfreezes polling on rotated backend id and resets optimistic thinking on command/voice errors', () => {
    const src = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    // Must never drop status poll responses when backend rotates r.id (error/stop/Esc).
    expect(src).not.toContain('if (!live || tag !== epoch.current || r.id !== state.id) return;');
    expect(src).toContain('if (r.id && r.id !== state.id)');
    expect(src).toContain('stateIdRef.current = r.id;');
    // Both command('start') and onSpeechCommit catch handlers must exit optimistic 'thinking'.
    const catchResets = src.match(/phase: 'error',\s*orb_state: 'idle',\s*status_label: null,\s*reason: errReason,/g) ?? [];
    expect(catchResets.length).toBeGreaterThanOrEqual(2);
    // deepdive_surface forwards non-empty answer text and annotations array.
    expect(src).toContain('text: answerText,');
    expect(src).toContain('annotations: annotationsToSend,');
    // After backend transitions to error/clarify, expanded bar renders note and keeps input enabled.
    const errExpanded = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 'new-rotated-id', phase: 'error', reason: 'clarify' }}
          initialExpanded={true}
        />
      </I18nProvider>,
    );
    expect(errExpanded).toContain('data-testid="deepdive-note"');
    expect(errExpanded).toContain('data-reason="clarify"');
    expect(errExpanded).not.toMatch(/data-testid="deepdive-input"[^>]*disabled=""/);
  });

  it('passes non-empty answer annotations through deepdive_surface with kind=answer', () => {
    const src = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    expect(src).toContain("kind: aiPoint ? 'label' : 'answer'");
    expect(src).toContain('const answerText = sanitizeDeepDiveDisplayText(state.answer || state.annotation?.text || \'\');');
  });

  it('renders all 5 mint-emerald HUD visual states cleanly across Light and Dark styles', () => {
    // Idle: cloud only (no pill, no stop button).
    const idleHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-hud-idle', phase: 'ready', orb_state: 'idle' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(idleHtml).toContain('data-testid="deepdive-orb"');
    expect(idleHtml).not.toContain('data-testid="deepdive-orb-pill"');
    expect(idleHtml).not.toContain('data-testid="deepdive-pill-stop"');

    // Open: expanded frosted bar with input and mic.
    const openHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-hud-open', phase: 'ready', orb_state: 'idle' }}
          initialExpanded={true}
        />
      </I18nProvider>,
    );
    expect(openHtml).toContain('data-testid="deepdive-input"');
    expect(openHtml).toContain('data-testid="deepdive-mic"');

    // Listening: soundwave + Listening + circular stop button.
    const listenHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-hud-listen', phase: 'listening', orb_state: 'listening' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(listenHtml).toContain('data-testid="deepdive-mic-wave"');
    expect(listenHtml).toContain('>Listening</span>');
    expect(listenHtml).toContain('data-testid="deepdive-pill-stop"');

    // Acting: status label + stop button.
    const actingHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-hud-act', phase: 'executing', orb_state: 'action' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(actingHtml).toContain('data-orb-state="action"');
    expect(actingHtml).toContain('data-status="Working"');
    expect(actingHtml).toContain('data-testid="deepdive-pill-stop"');

    // Reply: pill with stop button stays visible when answer is present.
    const replyHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-hud-reply', phase: 'listening', orb_state: 'listening', answer: 'I can show you how.' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(replyHtml).toContain('data-testid="deepdive-orb-pill"');
    expect(replyHtml).toContain('data-testid="deepdive-pill-stop"');

    // Showcase renders the 5-state strip matching Kai's approved reference.
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { search: '?window=skydive&dd_showcase=1' },
    };
    try {
      const showcaseHtml = renderToStaticMarkup(
        <I18nProvider>
          <DeepDiveWindow />
        </I18nProvider>,
      );
      for (const st of ['idle', 'open', 'listening', 'acting', 'reply']) {
        expect(showcaseHtml).toContain(`data-hud-state="${st}"`);
      }
      expect(showcaseHtml).toContain('Ask DeepDive');
      expect(showcaseHtml).toContain('Opening settings');
      expect(showcaseHtml).toContain('I can show you how.');
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }

    // Light and Dark theme selectors both exist cleanly for expanded HUD and waveform.
    const css = readFileSync('src/styles/deepDive.css', 'utf8');
    expect(css).toContain("[data-theme='light'] .deepdive:not(.dd-setup)");
    expect(css).toContain("html:not([data-theme='light']).skydive-window-mode .deepdive:not(.dd-setup)");
    expect(css).toContain("[data-theme='dark'] .dd-mic-wave i");
    expect(css).toContain('.dd-agent-press.is-secondary');
  });

  it('renders waiting countdown + Cancel, explicit v1.7.3 error codes, multiline Uzbek textarea, and zero legacy blue CSS', () => {
    // Waiting state (expanded): live countdown banner + Cancel button + provider/trace metadata.
    const waitHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{
            id: 't-wait',
            phase: 'waiting',
            retry_after_ms: 4200,
            cooldown_until_ms: Date.now() + 4200,
            failing_provider: 'gemini',
            failing_model: 'gemini-2.5-flash',
            cloud_trace_id: 'trace-1234567890abcdef',
          }}
          initialExpanded={true}
        />
      </I18nProvider>,
    );
    expect(waitHtml).toContain('data-phase="waiting"');
    expect(waitHtml).toContain('data-testid="deepdive-waiting"');
    expect(waitHtml).toContain('data-testid="deepdive-wait-cancel"');
    expect(waitHtml).toMatch(/Retrying in [45]s/);
    expect(waitHtml).toContain('gemini · gemini-2.5-flash');
    expect(waitHtml).toContain('trace trace-123456');

    // Waiting state (collapsed pill): shows countdown & instant Cancel stop button.
    const waitCollapsed = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-wait-col', phase: 'waiting', retry_after_ms: 3000 }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(waitCollapsed).toContain('data-orb-state="waiting"');
    expect(waitCollapsed).toContain('Retrying in 3s');
    expect(waitCollapsed).toContain('data-testid="deepdive-pill-stop"');

    // All new v1.7.3 error codes render clear localized messages and keep composer enabled.
    for (const code of [
      'all_providers_cooldown',
      'quota_exceeded',
      'provider_auth_failed',
      'unsupported_capability',
      'waf_blocked',
      'limit_429',
      'deepdive_limit',
      'timeout',
      'provider_unavailable',
    ]) {
      const html = renderToStaticMarkup(
        <I18nProvider>
          <DeepDiveWindow
            initialState={{ id: `t-${code}`, phase: 'error', reason: code, error_code: code }}
            initialExpanded={true}
          />
        </I18nProvider>,
      );
      expect(html).toContain(`data-reason="${code}"`);
      expect(html).toContain('data-testid="deepdive-note"');
      expect(html).not.toMatch(/data-testid="deepdive-input"[^>]*disabled=""/);
    }

    // Textarea supports multiline, Uzbek Unicode, dir="auto", and maxLength=4096.
    const composerHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't-txt', phase: 'ready' }} initialExpanded={true} />
      </I18nProvider>,
    );
    expect(composerHtml).toMatch(/<textarea[^>]*data-testid="deepdive-input"/);
    expect(composerHtml).toContain('rows="1"');
    expect(composerHtml).toContain('dir="auto"');
    expect(composerHtml).toContain('maxLength="4096"');

    // Zero legacy blue/cyan/neon/indigo CSS colors in deepDive.css + 12px shadow gutter + reduced motion.
    const css = readFileSync('src/styles/deepDive.css', 'utf8');
    expect(css).not.toMatch(
      /#(?:75b9ff|99cdfb|8dc4ff|38bdf8|29394d|0e223c|22d3ee|93c5fd|2681f5|e0f7ff|bae6fd|bddcff|233144|384c65|355070|0b1f36|a5d1fb|7dd3fc|52bcff|3d9fff|6868d7|5858c6|4d4dc2)/i,
    );
    expect(css).not.toMatch(/rgba\(\s*(?:56,\s*189,\s*248|34,\s*211,\s*238|147,\s*197,\s*253|14,\s*34,\s*60|104,\s*104,\s*215|2,\s*132,\s*199)/i);
    expect(css).toContain('padding: 12px;');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('#059669');
    expect(css).toContain('#10B981');
    expect(css).toContain('#34D399');
    expect(css).toContain('#6EE7B7');
    // Regression checks for live QA #263: light showcase theme, untruncated HUD pills, spaced header icons.
    expect(css).toContain("[data-theme='light'] .dd-showcase-board");
    expect(css).toContain("[data-theme='light'] .dd-showcase-expanded-frame .deepdive:not(.dd-setup)");
    expect(css).toContain('.dd-showcase-hud-card .dd-orb-pill-text');
    expect(css).toContain('text-overflow: clip');
    expect(css).toContain('.dd-showcase-action-icon');
  });
});

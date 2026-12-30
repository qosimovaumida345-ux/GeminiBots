import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeepDiveOverlay, readDeepDivePreviewFromSearch } from '../src/components/DeepDiveOverlay';
import { DeepDiveInk } from '../src/components/DeepDiveInk';
import {
  DeepDiveWindow,
  evaluatePreUploadSpeakerGate,
  runDeepDiveVoiceTurn,
} from '../src/components/DeepDiveWindow';
import { buildVoiceProfile, extractVoiceFeatures } from '../src/lib/voiceProfile';
import { ComputerOverlay } from '../src/components/ComputerOverlay';
import { I18nProvider } from '../src/lib/i18n';
import type { RuntimeApiClient } from '../src/lib/runtime';

function countMatches(html: string, pattern: string): number {
  return html.split(pattern).length - 1;
}

describe('DeepDive orb & OpenSky overlay integration', () => {
  it('re-exports DeepDiveOverlay as DeepDiveInk with zero canvas or Segoe Print', () => {
    expect(DeepDiveInk).toBe(DeepDiveOverlay);
    const inkSrc = readFileSync('src/components/DeepDiveInk.tsx', 'utf8');
    const overlaySrc = readFileSync('src/components/DeepDiveOverlay.tsx', 'utf8');
    expect(inkSrc).not.toContain('<canvas');
    expect(overlaySrc).not.toContain('<canvas');
    expect(overlaySrc).not.toContain('Segoe Print');
    expect(overlaySrc).toContain("from '../lib/opensky'");
    expect(overlaySrc).toContain("import '../styles/openskyOverlay.css'");
    const mainSrc = readFileSync('src/main.tsx', 'utf8');
    expect(mainSrc).toContain("windowParam === 'computer-overlay'");
    expect(mainSrc).toContain('<DeepDiveOverlay />');
  });

  it('renders strictly one orb across collapsed DeepDiveWindow and overlay states', () => {
    const collapsed = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'ready' }} initialExpanded={false} />
      </I18nProvider>,
    );
    expect(countMatches(collapsed, 'data-testid="deepdive-orb"')).toBe(1);
    expect(collapsed).toContain('data-orb-state="idle"');
    expect(collapsed).not.toContain('data-testid="deepdive-input"');

    const withOverlayOrb = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{ id: 't1', orb: true, orb_state: 'action', x: 600, y: 400 }}
      />,
    );
    expect(countMatches(withOverlayOrb, 'data-testid="deepdive-overlay-orb"')).toBe(1);
    expect(withOverlayOrb).toContain('data-orb-state="action"');
    expect(withOverlayOrb).not.toContain('data-testid="deepdive-orb-pulse"');

    const withoutOverlayOrb = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{ id: 't1', orb: false, text: 'Tayyor!' }}
      />,
    );
    expect(withoutOverlayOrb).not.toContain('data-testid="deepdive-overlay-orb"');
    expect(withoutOverlayOrb).toContain('data-testid="dd-annotation-answer"');
  });

  it('renders all 4 distinct orb states and ties click pulse strictly to fresh click_at_ms', () => {
    for (const orbState of ['idle', 'listening', 'model', 'action'] as const) {
      const phase =
        orbState === 'idle' ? 'ready' : orbState === 'listening' ? 'listening' : orbState === 'model' ? 'thinking' : 'executing';
      const html = renderToStaticMarkup(
        <I18nProvider>
          <DeepDiveWindow initialState={{ id: 't1', phase, orb_state: orbState }} initialExpanded={false} />
        </I18nProvider>,
      );
      expect(html).toContain(`data-orb-state="${orbState}"`);
    }

    const freshPulse = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        nowMs={10_300}
        initialPayload={{ id: 't1', orb: true, orb_state: 'action', x: 500, y: 450, click_at_ms: 10_000 }}
      />,
    );
    expect(freshPulse).toContain('dd-orb-tap');
    expect(freshPulse).toContain('data-testid="deepdive-orb-pulse"');
    expect(freshPulse).toContain('data-click-at-ms="10000"');

    const stalePulse = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        nowMs={12_000}
        initialPayload={{ id: 't1', orb: true, orb_state: 'action', x: 500, y: 450, pulse: true, click_at_ms: 10_000 }}
      />,
    );
    expect(stalePulse).not.toContain('data-testid="deepdive-orb-pulse"');
    expect(stalePulse).not.toContain('dd-orb-tap');

    const missingTimestamp = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        nowMs={10_300}
        initialPayload={{ id: 't1', orb: true, orb_state: 'action', x: 500, y: 450, pulse: true }}
      />,
    );
    expect(missingTimestamp).not.toContain('data-testid="deepdive-orb-pulse"');
  });

  it('places targetless answers cleanly across top, middle, bottom, left, and right regions with Uzbek/Cyrillic/long wrapping', () => {
    const sample =
      'O‘zbekiston Respublikasi poytaxti — Toshkent. G‘alaba va Ўзбекистон матни билан жуда узун тушунтириш satri ekrandan chiqib ketmaydi.';
    const tops: number[] = [];
    const lefts: number[] = [];

    for (const region of ['top', 'middle', 'bottom', 'left', 'right'] as const) {
      const html = renderToStaticMarkup(
        <DeepDiveOverlay
          viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
          initialPayload={{ id: 't1', text: sample, region, annotation: { kind: 'answer', text: sample, region } }}
        />,
      );
      expect(html).toContain(`data-region="${region}"`);
      expect(html).toContain('dir="auto"');
      expect(html).toContain('O‘zbekiston');
      expect(html).toContain('G‘alaba');
      expect(html).toContain('Ўзбекистон');
      const topMatch = html.match(/top:([\d.]+)px/);
      const leftMatch = html.match(/left:([\d.]+)px/);
      expect(topMatch).toBeTruthy();
      expect(leftMatch).toBeTruthy();
      tops.push(Number(topMatch![1]));
      lefts.push(Number(leftMatch![1]));
      // Top region must clear the orb + compact status pill beneath it (106px)
      if (region === 'top') {
        expect(Number(topMatch![1])).toBeGreaterThanOrEqual(106);
      }
      // Clamped inside viewport
      expect(Number(leftMatch![1])).toBeGreaterThanOrEqual(8);
      expect(Number(topMatch![1])).toBeGreaterThanOrEqual(8);
    }
    expect(new Set(tops).size).toBeGreaterThanOrEqual(3);
    expect(new Set(lefts).size).toBeGreaterThanOrEqual(3);
  });

  it('renders target-anchored label, box, and line marks and enforces click-through non-editable overlay', () => {
    const labelHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1920, height: 1080, scaleFactor: 1.25 }}
        initialPayload={{
          id: 't2',
          annotation: { kind: 'label', text: 'Mana shu tugma', x: 500, y: 500 },
        }}
      />,
    );
    expect(labelHtml).toContain('data-testid="dd-annotation-label"');
    expect(labelHtml).toContain('Mana shu tugma');
    expect(labelHtml).toContain('pointer-events:none');
    expect(labelHtml).not.toMatch(/<input|<textarea|contenteditable/i);

    const boxHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{
          id: 't3',
          annotation: { kind: 'box', text: 'Save', rect: [200, 300, 140, 60] },
        }}
      />,
    );
    expect(boxHtml).toContain('data-testid="dd-annotation-box"');
    expect(boxHtml).toContain('Save');

    const lineHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{
          id: 't4',
          annotation: { kind: 'line', text: 'Pointer', x: 200, y: 200, w: 180, h: 40 },
        }}
      />,
    );
    expect(lineHtml).toContain('data-testid="dd-annotation-line"');
    expect(lineHtml).toContain('<svg');
  });

  it('supports deterministic URL query preview params and clears cleanly', () => {
    expect(readDeepDivePreviewFromSearch('?window=computer-overlay')).toBeNull();
    expect(readDeepDivePreviewFromSearch('?window=computer-overlay&dd_preview=clear')).toBeNull();

    const answer = readDeepDivePreviewFromSearch(
      '?window=computer-overlay&dd_preview=answer&dd_text=Salom&dd_kind=answer&dd_region=bottom',
    );
    expect(answer?.text).toBe('Salom');
    expect(answer?.region).toBe('bottom');
    expect(answer?.annotation?.kind).toBe('answer');

    const pulse = readDeepDivePreviewFromSearch(
      '?window=computer-overlay&dd_preview=orb&dd_orb=1&dd_orb_state=action&dd_x=640&dd_y=420&dd_pulse=1&dd_click_at_ms=55555',
    );
    expect(pulse?.orb).toBe(true);
    expect(pulse?.orb_state).toBe('action');
    expect(pulse?.x).toBe(640);
    expect(pulse?.y).toBe(420);
    expect(pulse?.click_at_ms).toBe(55555);

    const cleared = renderToStaticMarkup(<DeepDiveOverlay initialPayload={null} />);
    expect(cleared).toBe('');
  });

  it('renders minimal expanded input pill without answer panel, approval only when needed, and 401/429 notes', () => {
    const pill = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't1', phase: 'ready', answer: 'Must render on screen only' }}
          initialExpanded
        />
      </I18nProvider>,
    );
    expect(pill).toContain('data-testid="deepdive-input"');
    expect(pill).toContain('data-testid="deepdive-mic"');
    expect(pill).toContain('data-testid="deepdive-stop"');
    expect(pill).toContain('data-testid="deepdive-close"');
    expect(pill).not.toContain('Must render on screen only');
    expect(pill).not.toContain('dd-answer');
    expect(pill).not.toContain('data-testid="dd-approval"');
    expect(pill).not.toContain('Resume');

    const approval = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{
            id: 't1',
            phase: 'approval',
            subject: 'Telegram',
            proposal: {
              action: 'send',
              target: 'Telegram',
              recipient: 'Test Contact',
              text: 'Salom, bu test xabar',
              expected: 'Message sent once',
            },
          }}
          initialExpanded
        />
      </I18nProvider>,
    );
    expect(approval).toContain('has-approval');
    expect(approval).toContain('data-testid="dd-approval"');
    expect(approval).toContain('Test Contact');
    expect(approval).toContain('Salom, bu test xabar');
    expect(approval).toContain('data-testid="dd-approve"');
    expect(approval).toContain('data-testid="dd-cancel"');

    const auth401 = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'error', reason: 'login_401' }} initialExpanded />
      </I18nProvider>,
    );
    expect(auth401).toContain('data-reason="login_401"');
    expect(auth401).toContain('401');

    const limit429 = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'error', reason: 'limit_429' }} initialExpanded />
      </I18nProvider>,
    );
    expect(limit429).toContain('data-reason="limit_429"');
    expect(limit429).toContain('429');
  });

  it('keeps ComputerOverlay free of blue border frame, takeover badge, cluttered HUD, and stale click ripples', () => {
    const html = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: true,
          phase: 'executing',
          glow_mode: 'blue',
          paused_by_user_takeover: true,
          cursor_action: 'click',
          cursor_x: 300,
          cursor_y: 200,
          click_at_ms: Date.now() - 2500,
        }}
      />,
    );
    expect(html).not.toContain('glow-blue');
    expect(html).not.toContain('overlay-takeover-badge');
    expect(html).not.toContain('Paused — Mouse Takeover');
    expect(html).not.toContain('cursor-click-ripple');
    expect(html).not.toContain('computer-overlay-hud');
    expect(html).not.toContain('Esc × 2 to abort');
  });

  it('defaults DeepDiveWindow expanded without manual selectors, shows Clear Memory & unmuted mic, and auto-submits voice turns', async () => {
    const defaultOpen = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'ready', memory_count: 0 }} />
      </I18nProvider>,
    );
    expect(defaultOpen).toContain('data-testid="deepdive-input"');
    expect(defaultOpen).toContain('data-testid="deepdive-mic"');
    expect(defaultOpen).toContain('data-muted="false"');
    expect(defaultOpen).toContain('data-testid="deepdive-clear-memory"');
    expect(defaultOpen).toMatch(/data-testid="deepdive-clear-memory"[^>]*disabled=""/);
    expect(defaultOpen).not.toContain('data-testid="dd-target"');
    expect(defaultOpen).not.toContain('dd-controls');
    expect(defaultOpen).not.toContain('aria-label="STT"');
    expect(defaultOpen).not.toContain('0/60 · 0/40');
    expect(defaultOpen).not.toContain('0/12 · 0/6');

    const withMemory = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'ready', memory_count: 3 }} />
      </I18nProvider>,
    );
    expect(withMemory).not.toMatch(/data-testid="deepdive-clear-memory"[^>]*disabled=""/);

    const idleCollapsed = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'ready' }} initialExpanded={false} />
      </I18nProvider>,
    );
    expect(idleCollapsed).not.toContain('data-testid="deepdive-orb-pill"');

    const expectedPills: Array<[string, 'listening' | 'model' | 'action', string]> = [
      ['listening', 'listening', 'Listening'],
      ['thinking', 'model', 'Thinking'],
      ['executing', 'action', 'Working'],
      ['approval', 'action', 'Approval'],
    ];
    for (const [phase, orbState, label] of expectedPills) {
      const collapsedHtml = renderToStaticMarkup(
        <I18nProvider>
          <DeepDiveWindow
            initialState={{ id: 't1', phase, orb_state: orbState }}
            initialExpanded={false}
          />
        </I18nProvider>,
      );
      expect(collapsedHtml).toContain('data-testid="deepdive-orb-pill"');
      expect(collapsedHtml).toContain(`>${label}</span>`);
    }

    const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const mockClient = {
      deepDive: async (op: string, payload: Record<string, unknown> = {}) => {
        calls.push({ op, payload });
        if (op === 'audio') return { id: 't1', phase: 'ready', text: 'Robloxni och' };
        return { id: 't1', phase: 'thinking', orb_state: 'model', status_label: 'Thinking' };
      },
    } as unknown as RuntimeApiClient;

    let audioCounted = 0;
    let submittingCount = 0;
    let heardTranscript = '';
    const ok = await runDeepDiveVoiceTurn({
      client: mockClient,
      id: 't1',
      lang: 'uz',
      consent: { languages: ['uz', 'ru'], microphone: true },
      wavBase64: 'UklGRg==',
      hwnd: 123,
      profile: '',
      onAudioCount: () => {
        audioCounted += 1;
      },
      onTranscript: (text) => {
        heardTranscript = text;
      },
      onSubmitting: () => {
        submittingCount += 1;
      },
    });
    expect(ok.kind).toBe('submitted');
    expect(audioCounted).toBe(1);
    expect(heardTranscript).toBe('Robloxni och');
    expect(submittingCount).toBe(1);
    expect(calls).toEqual([
      {
        op: 'audio',
        payload: {
          id: 't1',
          lang: 'uz',
          audio: 'UklGRg==',
          voice_consent: true,
          screen_consent: true,
          spoken_languages: ['uz', 'ru'],
        },
      },
      {
        op: 'start',
        payload: {
          id: 't1',
          text: 'Robloxni och',
          source: 'voice_auto',
          hwnd: 123,
          profile: '',
          voice_consent: true,
          screen_consent: true,
          spoken_languages: ['uz', 'ru'],
        },
      },
    ]);

    calls.length = 0;
    const noiseClient = {
      deepDive: async (op: string) => ({ id: 't1', phase: 'ready', text: op === 'audio' ? '[noise]' : '' }),
    } as unknown as RuntimeApiClient;
    const noiseRes = await runDeepDiveVoiceTurn({
      client: noiseClient,
      consent: { microphone: true, languages: ['uz'] },
      id: 't1',
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(noiseRes.kind).toBe('noise');

    const winSrc = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    expect(winSrc).toContain('expand(false)');
    expect(winSrc).toContain("source: 'voice_auto'");
    expect(winSrc).toContain('status_label: statusPill || null');
    expect(winSrc).toContain('follow: false');
    expect(winSrc).toContain('state.ai_cursor');
    expect(winSrc).toMatch(/hasAiCursor\s*\?\s*false/);
  });

  it('renders DeepDiveOverlay Working pill under orb clearing top answer and strips raw JSON', () => {
    const preview = readDeepDivePreviewFromSearch(
      '?window=computer-overlay&dd_orb=1&dd_orb_state=action&dd_status=Working&dd_text=Tayyor',
    );
    expect(preview?.status_label).toBe('Working');
    expect(preview?.orb).toBe(true);

    const html = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1920, height: 1080, scaleFactor: 1 }}
        initialPayload={{
          id: 't1',
          orb: true,
          orb_state: 'action',
          status_label: 'Working',
          text: 'Roblox ochilyapti',
          region: 'top',
          annotation: { kind: 'answer', text: 'Roblox ochilyapti', region: 'top' },
        }}
      />,
    );
    expect(html).toContain('data-testid="deepdive-overlay-orb-pill"');
    expect(html).toContain('>Working</span>');

    const orbTransform = html.match(/translate3d\([\d.]+px,\s*([\d.]+)px,\s*0\)/);
    expect(orbTransform).toBeTruthy();
    const orbY = Number(orbTransform![1]);
    expect(orbY + 72).toBeLessThanOrEqual(106);

    const answerMatch = html.match(/data-testid="dd-annotation-answer"[^>]*top:([\d.]+)px/);
    expect(answerMatch).toBeTruthy();
    expect(Number(answerMatch![1])).toBeGreaterThanOrEqual(106);

    const rawJsonHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{
          id: 't2',
          orb: false,
          text: '```json\n{"thought":"open roblox","action":"navigate","target":"https://roblox.com"}\n```',
          region: 'top',
        }}
      />,
    );
    expect(rawJsonHtml).toBe('');
  });

  it('renders acoustic wave rings on listening, orbit arc state classes, dual click pulse rings, and amber Approval pill', () => {
    const listeningHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{
          id: 't-listen',
          orb: true,
          orb_state: 'listening',
          status_label: 'Listening',
          x: 500,
          y: 56,
        }}
      />,
    );
    expect(listeningHtml).toContain('data-testid="deepdive-orb-wave"');
    expect(listeningHtml).toContain('dd-orb-wave is-delay');
    expect(listeningHtml).toContain('state-listening');
    expect(listeningHtml).toContain('data-status="Listening"');

    const modelHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{
          id: 't-model',
          orb: true,
          orb_state: 'model',
          status_label: 'Thinking',
          x: 500,
          y: 56,
        }}
      />,
    );
    expect(modelHtml).not.toContain('skydive-orbit-arc');
    expect(modelHtml).toContain('skydive-core-sheen');
    expect(modelHtml).toContain('state-model');
    expect(modelHtml).not.toContain('data-testid="deepdive-orb-wave"');

    const actionPulseHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        nowMs={10_200}
        initialPayload={{
          id: 't-act',
          orb: true,
          orb_state: 'action',
          status_label: 'Working',
          x: 520,
          y: 480,
          click_at_ms: 10_000,
        }}
      />,
    );
    expect(actionPulseHtml).toContain('skydive-cursor-glyph');
    expect(actionPulseHtml).toContain('dd-orb-pulse-ring is-secondary');
    expect(actionPulseHtml).toContain('state-action');

    const approvalCollapsed = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-app', phase: 'approval', orb_state: 'action' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(approvalCollapsed).toContain('data-status="Approval"');
    expect(approvalCollapsed).toContain('>Approval</span>');
  });

  it('renders simultaneous multi-mark Skydive overlay (box, circle, arrow, line, pointer, label, answer) and negative-delta vectors', () => {
    const demo = readDeepDivePreviewFromSearch('?window=computer-overlay&dd_preview=skydive_demo');
    expect(demo?.orb).toBe(true);
    expect(demo?.annotations?.length).toBe(7);

    const demoHtml = renderToStaticMarkup(
      <DeepDiveOverlay viewport={{ width: 1280, height: 720, scaleFactor: 1 }} initialPayload={demo} />,
    );
    expect(demoHtml).toContain('data-testid="dd-marks-svg"');
    expect(demoHtml).toContain('viewBox="0 0 1280 720"');
    expect(demoHtml).toContain('data-testid="dd-annotation-box"');
    expect(demoHtml).toContain('data-testid="dd-annotation-circle"');
    expect(demoHtml).toContain('data-testid="dd-annotation-arrow"');
    expect(demoHtml).toContain('data-testid="dd-annotation-line"');
    expect(demoHtml).toContain('data-testid="dd-annotation-pointer"');
    expect(demoHtml).toContain('data-testid="dd-annotation-label"');
    expect(demoHtml).toContain('data-testid="dd-annotation-answer"');
    expect(demoHtml).toContain('marker-end="url(#dd-arrow-head-');
    expect(demoHtml).toContain('Asosiy oyna');
    expect(demoHtml).toContain('Shu yerga bosing');
    expect(demoHtml).toContain('Boshlash nuqtasi');
    expect(demoHtml).toContain('Mana shu tugma');
    expect(demoHtml).toContain('deepdive-overlay-orb');
    expect(demoHtml).toContain('>Working</span>');
    expect(demoHtml).toContain('pointer-events:none');
    expect(demoHtml).not.toMatch(/<input|<textarea|contenteditable/i);

    // Negative dx/dy vector must preserve true start/end coordinates in full-viewport SVG (no clipping).
    const negHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1000, height: 500, scaleFactor: 1 }}
        initialPayload={{
          id: 'neg',
          annotations: [
            { kind: 'arrow', x: 800, y: 400, x2: 200, y2: 100, color: '#22d3ee', text: 'Chap yuqoriga' },
            { kind: 'line', x: 700, y: 300, w: -300, h: -150, text: '' },
          ],
        }}
      />,
    );
    expect(negHtml).toMatch(/data-testid="dd-annotation-arrow"[^>]*d="M 800 200 Q [\d.-]+ [\d.-]+ 200 50"/);
    expect(negHtml).toMatch(/data-testid="dd-annotation-line"[^>]*x1="700"[^>]*y1="150"[^>]*x2="400"[^>]*y2="75"/);
    expect(negHtml).toContain('stroke:#22d3ee');

    // dd_marks JSON query preview parses cleanly and rejects raw tool JSON text.
    const marksParam = encodeURIComponent(
      JSON.stringify([
        { kind: 'circle', x: 300, y: 300, text: 'Doira' },
        { kind: 'pointer', x: 650, y: 420, text: 'Nuqta' },
        { kind: 'answer', text: '{"thought":"secret","action":"click"}', region: 'bottom' },
      ]),
    );
    const parsed = readDeepDivePreviewFromSearch(`?dd_marks=${marksParam}`);
    expect(parsed?.annotations?.length).toBe(2);
    const parsedHtml = renderToStaticMarkup(
      <DeepDiveOverlay viewport={{ width: 1280, height: 720, scaleFactor: 1 }} initialPayload={parsed} />,
    );
    expect(parsedHtml).toContain('data-testid="dd-annotation-circle"');
    expect(parsedHtml).toContain('data-testid="dd-annotation-pointer"');
    expect(parsedHtml).not.toContain('secret');

    // Invalid dd_marks JSON returns null cleanly.
    expect(readDeepDivePreviewFromSearch('?dd_marks=%7Bbad')).toBeTruthy();
    const badHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={readDeepDivePreviewFromSearch('?dd_marks=%7Bbad')}
      />,
    );
    expect(badHtml).toBe('');
  });

  it('renders heard_text pill, calibration wizard via ?dd_calibrate=1, and blocks speaker bleed with zero STT call', async () => {
    const overlayHeard = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1280, height: 720, scaleFactor: 1 }}
        initialPayload={{
          id: 't-heard',
          orb: true,
          orb_state: 'model',
          status_label: 'Thinking',
          heard_text: 'Chrome ni och',
        }}
      />,
    );
    expect(overlayHeard).toContain('data-testid="deepdive-overlay-heard-text"');
    expect(overlayHeard).toContain('Siz: Chrome ni och');

    const windowHeard = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-heard', phase: 'thinking', heard_text: 'Chrome ni och' }}
          initialExpanded
        />
      </I18nProvider>,
    );
    expect(windowHeard).toContain('data-testid="deepdive-heard-text"');
    expect(windowHeard).toContain('You: Chrome ni och');
    expect(windowHeard).toContain('data-testid="deepdive-calibrate"');

    // ?dd_calibrate=1 preview opens Calibration Wizard card cleanly without runtime 43111.
    const origWin = (globalThis as any).window;
    (globalThis as any).window = {
      location: { search: '?window=skydive&dd_calibrate=1' },
    };
    try {
      const calHtml = renderToStaticMarkup(
        <I18nProvider>
          <DeepDiveWindow />
        </I18nProvider>,
      );
      expect(calHtml).toContain('has-calibration');
      expect(calHtml).toContain('data-testid="dd-calibration"');
      expect(calHtml).toContain('Salom DeepDive, meni eshityapsanmi?');
      expect(calHtml).toContain('data-testid="dd-cal-skip"');
    } finally {
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }

    // Speaker-bleed gate calls audio_meter only and makes zero STT ('audio') calls.
    const synthTone = (f0: number, amp: number) => {
      const buf = new Float32Array(16000 * 0.5);
      for (let i = 0; i < buf.length; i += 1) {
        const t = i / 16000;
        buf[i] = amp * (0.6 * Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(4 * Math.PI * f0 * t));
      }
      return buf;
    };
    const operatorProfile = buildVoiceProfile(0.0025, [
      extractVoiceFeatures(synthTone(130, 0.08)),
    ]);
    const ops: string[] = [];
    const mockClient = {
      deepDive: async (op: string) => {
        ops.push(op);
        if (op === 'audio_meter') return { system_audio_peak: 0.22, speaker_active: true };
        return { id: 't1', phase: 'ready', text: 'SHOULD_NOT_CALL_STT' };
      },
    } as unknown as RuntimeApiClient;

    const bleedVerdict = await evaluatePreUploadSpeakerGate({
      client: mockClient,
      pcm16kSamples: synthTone(280, 0.014),
      durationMs: 500,
      profile: operatorProfile,
    });
    expect(bleedVerdict.accepted).toBe(false);
    expect(bleedVerdict.reason).toBe('system_audio_bleed');
    expect(ops).toEqual(['audio_meter']);
    expect(ops).not.toContain('audio');
  });

  it('renders agent_pointer preview with rounded Skydive pointer, click ripple, no dangling badge, and corner flip pinned to hotspot', () => {
    const preview = readDeepDivePreviewFromSearch(
      '?window=computer-overlay&dd_preview=agent_pointer&dd_pulse=1&dd_click_at_ms=20000',
    );
    expect(preview).toEqual({
      id: 'agent_pointer',
      text: '',
      x: 560,
      y: 420,
      orb: true,
      follow: true,
      orb_state: 'action',
      status_label: 'Working',
      pulse: true,
      click_at_ms: 20000,
    });

    const normalHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1000, height: 500, scaleFactor: 1 }}
        nowMs={20_120}
        initialPayload={preview}
      />,
    );
    expect(normalHtml).toContain('data-testid="deepdive-agent-pointer"');
    expect(normalHtml).toContain('translate3d(560px,210px,0)');
    expect(normalHtml).toContain('scale(1,1)');
    expect(normalHtml).toContain('viewBox="-4 -4 34 34"');
    expect(normalHtml).toContain('fill="#050608"');
    expect(normalHtml).toContain('stroke="#ffffff"');
    expect(normalHtml).toContain('stroke-width="2.6"');
    expect(normalHtml).toContain('stroke-linejoin="round"');
    expect(normalHtml).toContain('stroke-linecap="round"');
    expect(normalHtml).toContain('C -0.2 3.1 2.8 -0.4 7.2 1.2');
    expect(normalHtml).not.toContain('dd-agent-sign');
    expect(normalHtml).toContain('dd-agent-press');
    expect(normalHtml).toContain('is-pressed');

    const cornerHtml = renderToStaticMarkup(
      <DeepDiveOverlay
        viewport={{ width: 1000, height: 500, scaleFactor: 1 }}
        nowMs={20_120}
        initialPayload={{
          id: 'agent_corner',
          text: '',
          x: 990,
          y: 980,
          orb: true,
          follow: true,
          orb_state: 'action',
          status_label: 'Working',
          pulse: false,
          click_at_ms: null,
        }}
      />,
    );
    expect(cornerHtml).toContain('data-testid="deepdive-agent-pointer"');
    expect(cornerHtml).toContain('translate3d(990px,490px,0)');
    expect(cornerHtml).toContain('scale(-1,-1)');
    expect(cornerHtml).not.toContain('dd-agent-sign');
    expect(cornerHtml).not.toContain('dd-agent-press');

    const overlayCss = readFileSync('src/styles/openskyOverlay.css', 'utf8');
    expect(overlayCss).not.toMatch(/#e0f7ff/i);
    expect(overlayCss).not.toMatch(/rgba\(\s*155,\s*227,\s*251/i);
    expect(overlayCss).toContain('#ECFDF5');
    expect(overlayCss).toContain('rgba(110, 231, 183, 0.72)');
  });
});

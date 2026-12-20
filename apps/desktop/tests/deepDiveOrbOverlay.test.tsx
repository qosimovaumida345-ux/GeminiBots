import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeepDiveOverlay, readDeepDivePreviewFromSearch } from '../src/components/DeepDiveOverlay';
import { DeepDiveInk } from '../src/components/DeepDiveInk';
import { DeepDiveWindow, runDeepDiveVoiceTurn } from '../src/components/DeepDiveWindow';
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

  it('defaults DeepDiveWindow expanded with 60/40 budget, shows collapsed orb status pills, and auto-submits voice turns', async () => {
    const defaultOpen = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow initialState={{ id: 't1', phase: 'ready' }} />
      </I18nProvider>,
    );
    expect(defaultOpen).toContain('data-testid="deepdive-input"');
    expect(defaultOpen).toContain('data-testid="deepdive-mic"');
    expect(defaultOpen).toContain('0/60 · 0/40');
    expect(defaultOpen).not.toContain('0/12 · 0/6');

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
    const ok = await runDeepDiveVoiceTurn({
      client: mockClient,
      id: 't1',
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 123,
      profile: '',
      onAudioCount: () => {
        audioCounted += 1;
      },
      onSubmitting: () => {
        submittingCount += 1;
      },
    });
    expect(ok.kind).toBe('submitted');
    expect(audioCounted).toBe(1);
    expect(submittingCount).toBe(1);
    expect(calls).toEqual([
      { op: 'audio', payload: { id: 't1', lang: 'uz', audio: 'UklGRg==' } },
      { op: 'start', payload: { id: 't1', text: 'Robloxni och', source: 'voice_auto', hwnd: 123, profile: '' } },
    ]);

    calls.length = 0;
    const noiseClient = {
      deepDive: async (op: string) => ({ id: 't1', phase: 'ready', text: op === 'audio' ? '[noise]' : '' }),
    } as unknown as RuntimeApiClient;
    const noiseRes = await runDeepDiveVoiceTurn({
      client: noiseClient,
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
    expect(modelHtml).toContain('skydive-orbit-arc');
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
});

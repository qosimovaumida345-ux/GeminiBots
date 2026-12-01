import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { collectWorkspacePaths, scanContentForRisks } from '../src/lib/safetyGuard';
import { buildSafeResearchExportHtml } from '../src/lib/exportHtml';
import {
  ComputerOverlay,
  OVERLAY_CURSOR_SPECS,
  computeOverlayCursorPosition,
  getOverlayPhaseLabel,
  normalizeOverlayGlow,
} from '../src/components/ComputerOverlay';
import {
  BOT_MOODS,
  BOT_SHAPES,
  GeminiBot3D,
  type BotMood,
  type BotShape,
} from '../src/components/GeminiBot3D';
import {
  PET_CELEBRATE_MS,
  PET_IDLE_SLEEP_MS,
  PetCompanion,
  buildClipboardMicroReply,
  mapPetMood,
} from '../src/components/PetCompanion';
import { normalizeMemoryEntry, normalizePreviewResponse } from '../src/lib/runtime';

describe('Safety Guard: secrets, placeholders & unverified relative paths', () => {
  it('flags exposed API keys with redaction and placeholder tokens', () => {
    const sample = [
      'const apiKey = "sk-proj-1234567890abcdefghijklmnop";',
      'const fallback = "YOUR_API_KEY";',
      'const hardPath = "/Users/alice/private/key.pem";',
    ].join('\n');

    const risks = scanContentForRisks(sample);
    const labels = risks.map((r) => r.label);
    expect(labels.some((l) => l.includes('sk-...'))).toBe(true);
    expect(labels).toContain('Unfilled placeholder token');
    expect(labels).toContain('Hardcoded POSIX user path');
    // Must redact secret in snippet
    const secretRisk = risks.find((r) => r.kind === 'secret');
    expect(secretRisk?.snippet).not.toContain('1234567890abcdefghijklmnop');
  });

  it('validates relative imports against collected workspace tree paths', () => {
    const known = collectWorkspacePaths({
      name: 'root',
      relative_path: '',
      kind: 'dir',
      children: [
        {
          name: 'src',
          relative_path: 'src',
          kind: 'dir',
          children: [
            { name: 'app.ts', relative_path: 'src/app.ts', kind: 'file', children: [] },
            { name: 'utils.ts', relative_path: 'src/utils.ts', kind: 'file', children: [] },
          ],
        },
      ],
    });
    expect(known.has('src/utils.ts')).toBe(true);

    const risks = scanContentForRisks(
      `import { ok } from './utils';\nimport { ghost } from './hallucinatedHelper';`,
      {
        activeFilePath: 'src/app.ts',
        knownWorkspacePaths: known,
        checkWorkspaceImports: true,
      },
    );
    expect(risks.some((r) => r.kind === 'unverified_path' && r.snippet === './hallucinatedHelper')).toBe(true);
    expect(risks.some((r) => r.snippet === './utils')).toBe(false);
  });
});

describe('Deep Research HTML / Slides Export XSS safety', () => {
  it('strips malicious script tags, event handlers, and javascript: citations', () => {
    const html = buildSafeResearchExportHtml(
      'Audit <script>alert(1)</script>',
      '# Executive Summary\n\nVerified findings.\n\n## Details\n\n<img src="x" onerror="alert(2)" /> [bad](javascript:alert(3))',
      [
        {
          title: 'Official Docs',
          canonical_url: 'https://ai.google.dev/docs',
          domain: 'ai.google.dev',
          excerpt: 'Safe excerpt',
        },
        {
          title: 'XSS Link',
          canonical_url: 'javascript:alert(99)',
          domain: 'evil.example',
        },
      ],
    );

    expect(html).toContain('default-src \'none\'');
    expect(html).toContain('slide-card');
    expect(html).toContain('https://ai.google.dev/docs');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('onerror=');
    expect(html).not.toContain('javascript:alert');
    expect(html).toContain('#blocked-unsafe-url');
  });
});

describe('ComputerOverlay Blue-Only Glow, Phase Label & Multi-Monitor Coords', () => {
  it('never returns rainbow and keys labels off phase', () => {
    expect(normalizeOverlayGlow({ active: true, phase: 'planning', glow_mode: 'blue' })).toBe('blue');
    expect(normalizeOverlayGlow({ active: true, phase: 'executing', glow_mode: 'rainbow' })).toBe('blue');
    expect(normalizeOverlayGlow({ active: false, phase: 'idle', glow_mode: 'none' })).toBe('none');

    expect(getOverlayPhaseLabel('planning')).toBe('Reasoning Plan');
    expect(getOverlayPhaseLabel('executing')).toBe('Computer Executing');
    expect(getOverlayPhaseLabel('verifying')).toBe('Computer Executing');
    expect(getOverlayPhaseLabel('error')).toBe('Computer Error');
  });

  it('calculates cursor coordinates across multi-monitor origins and HiDPI scales', () => {
    const onSecondMonitor = computeOverlayCursorPosition({
      screen_cursor_x: 2420,
      screen_cursor_y: 440,
      mon_x: 1920,
      mon_y: 40,
      mon_scale: 1,
    });
    expect(onSecondMonitor).toEqual({ cssX: 500, cssY: 400, showCursor: true });

    const withRelativeScaled = computeOverlayCursorPosition({
      relative_cursor_x: 1000,
      relative_cursor_y: 600,
      mon_scale: 2,
    });
    expect(withRelativeScaled).toEqual({ cssX: 500, cssY: 300, showCursor: true });
  });
});

describe('Pet Companion Clipboard Micro-Reply', () => {
  it('handles empty text, Uzbek translation detection, and error diagnosis', () => {
    expect(buildClipboardMicroReply('', 'explain')).toContain('Clipboard is empty');
    expect(buildClipboardMicroReply('Bu ilova yaxshi ishlaydi', 'translate')).toContain('Uzbek');
    expect(buildClipboardMicroReply('TypeError: cannot read properties of undefined', 'fix')).toContain(
      'Fix Diagnosis',
    );
  });
});

describe('v0.9.0 Regression Hardening: Runtime Normalizers, Overlay Terminal State, ESM Imports & XSS Sanitization', () => {
  it('coerces inactive/terminal ComputerOverlay state to none glow regardless of glow_mode', () => {
    expect(normalizeOverlayGlow({ active: false, phase: 'idle', glow_mode: 'blue' })).toBe('none');
    expect(normalizeOverlayGlow({ active: false, phase: 'done', glow_mode: 'blue' })).toBe('none');
    expect(normalizeOverlayGlow({ active: false, phase: 'executing', glow_mode: 'rainbow' })).toBe('blue');
  });

  it('normalizes both nested Rust preview responses and flat shapes', () => {
    const started = normalizePreviewResponse({
      ok: true,
      preview: {
        id: 'prev_1',
        workspace_root: 'C:/repo',
        url: 'http://127.0.0.1:4123',
        port: 4123,
        status: 'running',
        logs: ['ready'],
      },
    });
    expect(started.active).toBe(true);
    expect(started.url).toBe('http://127.0.0.1:4123');
    expect(started.logs).toEqual(['ready']);

    const polled = normalizePreviewResponse(
      {
        sessions: [
          {
            id: 'prev_2',
            workspace_root: 'C:\\repo\\sub',
            url: 'http://127.0.0.1:5001',
            status: 'running',
            logs: [],
          },
        ],
      },
      'C:/repo/sub',
    );
    expect(polled.active).toBe(true);
    expect(polled.id).toBe('prev_2');

    const empty = normalizePreviewResponse({ sessions: [] });
    expect(empty.active).toBe(false);
    expect(empty.url).toBeNull();
  });

  it('normalizes Rust memory records using key/value alongside title/content', () => {
    const entry = normalizeMemoryEntry({
      id: 'mem_1',
      scope: 'global',
      key: 'Coding style',
      value: 'Always use strict TypeScript.',
    });
    expect(entry.title).toBe('Coding style');
    expect(entry.content).toBe('Always use strict TypeScript.');
  });

  it('detects NVIDIA/GitHub PAT secrets and resolves TypeScript ESM .js -> .ts relative imports', () => {
    const secretText = [
      'NVIDIA_API_KEY=nvapi-1234567890abcdef1234567890abcdef',
      'GH_PAT=github_pat_11ABCDEFG0123456789abcdef',
    ].join('\n');
    const secretRisks = scanContentForRisks(secretText);
    expect(secretRisks.some((r) => r.label.includes('NVIDIA'))).toBe(true);
    expect(secretRisks.some((r) => r.label.includes('GitHub'))).toBe(true);

    const known = collectWorkspacePaths({
      name: 'root',
      relative_path: '',
      kind: 'dir',
      children: [
        {
          name: 'src',
          relative_path: 'src',
          kind: 'dir',
          children: [
            { name: 'index.ts', relative_path: 'src/index.ts', kind: 'file', children: [] },
            { name: 'helper.ts', relative_path: 'src/helper.ts', kind: 'file', children: [] },
          ],
        },
      ],
    });
    const tsImportRisks = scanContentForRisks(`import { fn } from './helper.js';`, {
      activeFilePath: 'src/index.ts',
      knownWorkspacePaths: known,
      checkWorkspaceImports: true,
    });
    expect(tsImportRisks).toEqual([]);
  });

  it('strips svg/iframe/vbscript payloads from exported research HTML', () => {
    const html = buildSafeResearchExportHtml(
      'Security Audit',
      'Body <svg onload="alert(1)"><script>x</script></svg><iframe src="https://evil.test"></iframe>',
      [{ title: 'Bad', canonical_url: 'vbscript:msgbox(1)', domain: 'bad.test' }],
    );
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('vbscript:');
  });

  it('flags Stripe keys, DB credential URLs, Bearer tokens, generic sk- keys, and sensitive .env lines without false positives on placeholders', () => {
    const leaked = [
      'STRIPE_SECRET_KEY=sk_live_TEST1234567890abcdef',
      'STRIPE_WEBHOOK=whsec_test_1234567890abcdef',
      'DATABASE_URL=postgres://admin:superpass123@db.prod.local:5432/app',
      'MYSQL_URL=mysql://root:mysecretpw9@10.0.0.2:3306/orders',
      'AUTH_HEADER="Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig12345678"',
      'CUSTOM_KEY=sk-custom_abcdef1234567890',
      'JWT_SIGNING_SECRET=prod_jwt_super_secret_value_99',
    ].join('\n');

    const risks = scanContentForRisks(leaked);
    const labels = risks.map((r) => r.label);
    expect(labels.some((l) => l.includes('sk_live_'))).toBe(true);
    expect(labels.some((l) => l.includes('whsec_'))).toBe(true);
    expect(labels).toContain('Database connection string with credentials');
    expect(labels).toContain('Hardcoded Bearer authorization token');
    expect(labels.some((l) => l.includes('sk-...'))).toBe(true);
    expect(labels).toContain('Sensitive .env assignment');

    const safeEnv = [
      'PORT=3000',
      'OPENAI_API_KEY=your_api_key_here',
      'JWT_SECRET=changeme_for_local',
      'EMPTY_TOKEN=""',
      'AUTH_TOKEN=false',
      'DOCS_NOTE="Authorization: Bearer <token>"',
      'LOCAL_DB=postgres://user:pass@localhost:5432/app',
      'MASKED_DB=postgres://admin:***@db.prod.local:5432/app',
      'GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }}',
      'APP_API_KEY=${OPENAI_API_KEY}',
      'RUNTIME_TOKEN=process.env.RUNTIME_TOKEN',
    ].join('\n');
    const safeSecrets = scanContentForRisks(safeEnv).filter((r) => r.kind === 'secret');
    expect(safeSecrets).toEqual([]);
  });
});

describe('R1 Smooth 1.2x Cursor Overlay specs, (0,0) visibility & CSS invariants', () => {
  it('shows active cursors at (0, 0) while hiding missing, inactive, or idle cursors', () => {
    expect(
      computeOverlayCursorPosition({
        active: true,
        screen_cursor_x: 0,
        screen_cursor_y: 0,
        cursor_action: 'click',
      }),
    ).toEqual({ cssX: 0, cssY: 0, showCursor: true });

    expect(
      computeOverlayCursorPosition({
        relative_cursor_x: 0,
        relative_cursor_y: 0,
      }),
    ).toEqual({ cssX: 0, cssY: 0, showCursor: true });

    expect(
      computeOverlayCursorPosition({
        active: true,
        phase: 'planning',
      }),
    ).toEqual({ cssX: 0, cssY: 0, showCursor: false });

    expect(
      computeOverlayCursorPosition({
        active: false,
        screen_cursor_x: 0,
        screen_cursor_y: 0,
      }),
    ).toEqual({ cssX: 0, cssY: 0, showCursor: false });

    expect(
      computeOverlayCursorPosition({
        active: true,
        screen_cursor_x: 240,
        screen_cursor_y: 180,
        cursor_action: 'idle',
      }),
    ).toEqual({ cssX: 240, cssY: 180, showCursor: false });
  });

  it('renders 1.2x Codex-style blue cursor SSR markup with initial transform, one-shot click ripple, and (0,0) support', () => {
    expect(OVERLAY_CURSOR_SPECS.svgSizePx).toBe(31.2);
    expect(OVERLAY_CURSOR_SPECS.rippleSizePx).toBe(33.6);
    expect(OVERLAY_CURSOR_SPECS.tagFontSizePx).toBe(13.2);

    const html = renderToStaticMarkup(
      React.createElement(ComputerOverlay, {
        initialState: {
          active: true,
          phase: 'executing',
          glow_mode: 'rainbow',
          screen_cursor_x: 2280,
          screen_cursor_y: 280,
          mon_x: 1920,
          mon_y: 0,
          cursor_action: 'click',
          active_bot_name: 'Gemini',
          updated_at: '2026-12-01T11:00:00Z',
        },
      }),
    );

    expect(html).toContain('data-testid="computer-overlay-root"');
    expect(html).toContain('data-glow="blue"');
    expect(html).not.toContain('glow-rainbow');
    expect(html).toContain('data-testid="computer-overlay-cursor"');
    expect(html).toContain('translate3d(360px, 280px, 0)');
    expect(html).toContain('width="31.2"');
    expect(html).toContain('height="31.2"');
    expect(html).toContain('viewBox="0 0 32 32"');
    expect(html).toContain('stroke-width="2.16"');
    expect(html).toContain('#93C5FD');
    expect(html).toContain('#3B82F6');
    expect(html).toContain('#1D4ED8');
    expect(html).toContain('data-testid="cursor-click-ripple"');
    expect(html).toContain('cursor-click-ripple-secondary');
    expect(html).toContain('data-testid="cursor-bot-tag"');
    expect(html).toContain('Gemini · click');

    const rawOverlayHtml = renderToStaticMarkup(
      React.createElement(ComputerOverlay, {
        initialState: {
          active: true,
          phase: 'executing',
          glow_mode: 'blue',
          screen_cursor_x: 120,
          screen_cursor_y: 80,
          cursor_action: 'move',
          active_bot: 'Atlas',
          action_summary: 'Click Save',
          target_window: 'Editor',
        },
      }),
    );
    expect(rawOverlayHtml).toContain('Atlas · move');
    expect(rawOverlayHtml).toContain('Click Save');
    expect(rawOverlayHtml).toContain('Editor');

    const zeroHtml = renderToStaticMarkup(
      React.createElement(ComputerOverlay, {
        initialState: {
          active: true,
          phase: 'executing',
          glow_mode: 'blue',
          screen_cursor_x: 0,
          screen_cursor_y: 0,
          cursor_action: 'move',
          active_bot_name: 'Gemini',
        },
      }),
    );
    expect(zeroHtml).toContain('data-testid="computer-overlay-cursor"');
    expect(zeroHtml).toContain('translate3d(0px, 0px, 0)');
    expect(zeroHtml).not.toContain('data-testid="cursor-click-ripple"');
  });

  it('enforces 1.2x cursor CSS rules, one-shot ripple, and WebView2-safe Pet dock styling in studio.css', () => {
    const cssPath = path.resolve(__dirname, '../src/styles/studio.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    expect(css).toMatch(/\.computer-overlay-cursor\s*\{[^}]*gap:\s*4\.8px/);
    expect(css).not.toMatch(/\.computer-overlay-cursor\s*\{[^}]*transition:\s*transform/);
    expect(css).toMatch(/\.cursor-pointer-svg\s*\{[^}]*width:\s*31\.2px/);
    expect(css).toMatch(/\.cursor-pointer-svg\s*\{[^}]*height:\s*31\.2px/);
    expect(css).toMatch(/\.cursor-pointer-svg\s*\{[^}]*margin-top:\s*-1px/);
    expect(css).toMatch(/\.cursor-pointer-svg\s*\{[^}]*margin-left:\s*-1px/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*width:\s*33\.6px/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*top:\s*-16\.8px/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*left:\s*-16\.8px/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*1 forwards/);
    expect(css).not.toMatch(/\.cursor-click-ripple\s*\{[^}]*infinite/);
    expect(css).toMatch(/\.cursor-click-ripple-secondary\s*\{[^}]*width:\s*25\.6px/);
    expect(css).toMatch(/\.cursor-click-ripple-secondary\s*\{[^}]*75ms 1 both/);
    expect(css).toMatch(/\.cursor-bot-tag\s*\{[^}]*font-size:\s*13\.2px/);
    expect(css).toMatch(/\.cursor-bot-tag\s*\{[^}]*margin-top:\s*16\.8px/);
    expect(css).toMatch(/\.cursor-bot-tag\s*\{[^}]*padding:\s*2\.4px 9\.6px/);
    expect(css).toMatch(/\.cursor-bot-tag\s*\{[^}]*rgba\(11,\s*15,\s*28,\s*0\.90\)/);

    expect(css).not.toMatch(/\.pet-float-motion\s*\{[^}]*animation:\s*pet-bob/);
    expect(css).not.toMatch(/\.pet-dock-btn\s*\{[^}]*backdrop-filter/);
    expect(css).toMatch(/\.pet-dock-btn\s*\{[^}]*rgba\(14,\s*16,\s*23,\s*0\.94\)/);
    expect(css).toMatch(/\.pet-dock-bar\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(css).toMatch(/\.bot-sleep-z-1\s*\{[^}]*transform-box:\s*fill-box/);
    expect(css).toMatch(/\.bot-sleep-z-2\s*\{[^}]*transform-box:\s*fill-box/);
    expect(css).toMatch(/\.pet-bubble\s*\{[^}]*max-height:\s*104px/);
    expect(css).toMatch(/\.pet-bubble\s*\{[^}]*overflow:\s*hidden/);
    expect(css).toMatch(/\.pet-bubble-title-name\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.pet-clipboard-bubble\s*\{[^}]*max-height:\s*104px/);
    expect(css).toContain('@keyframes bot-sleep-z-float');
    expect(css).toContain('@keyframes pet-celebrate-burst');
  });
});

describe('R3 GeminiBot3D 8-mood SSR & PetCompanion state reactivity', () => {
  it('renders all 8 GeminiBot3D moods across sizes (26, 104, 136) and shapes cleanly via SSR', () => {
    expect(BOT_MOODS).toEqual([
      'idle',
      'listening',
      'thinking',
      'working',
      'happy',
      'waiting',
      'error',
      'sleeping',
    ]);

    const sizes = [26, 104, 136];
    const shapes: BotShape[] = ['cat', 'fox', 'bunny', 'owl', 'robot', 'crown', 'gem', 'crystal', 'prism', 'alien', 'squircle'];

    for (const mood of BOT_MOODS) {
      for (const size of sizes) {
        const html = renderToStaticMarkup(
          React.createElement(GeminiBot3D, {
            shape: 'cat',
            finish: 'gemini_rainbow',
            mood: mood as BotMood,
            size,
            celebrating: mood === 'happy',
          }),
        );
        expect(html).toContain('data-testid="gemini-bot-3d"');
        expect(html).toContain('shape-rendering="geometricPrecision"');
        expect(html).toContain(`data-mood="${mood}"`);
        expect(html).toContain('r="47"');
        expect(html).not.toContain('r="51"');
        expect(html.toLowerCase()).not.toContain('<select');

        if (size < 44) {
          expect(html).not.toContain('data-accent=');
          expect(html).not.toContain('<filter');
        } else {
          expect(html).toContain('data-accent="cat"');
          expect(html).toContain('<filter');
        }
        if (mood === 'sleeping' && size >= 44) {
          expect(html).toContain('bot-sleep-z-glyphs');
        }
        if (mood === 'happy' && size >= 48) {
          expect(html).toContain('bot-celebrate-burst');
        }
      }
    }

    for (const shape of shapes) {
      const html = renderToStaticMarkup(
        React.createElement(GeminiBot3D, {
          shape,
          finish: shape === 'robot' ? 'ceramic_pearl' : 'studio_obsidian',
          mood: 'working',
          size: 104,
        }),
      );
      expect(html).toContain(`data-accent="${shape}"`);
      if (shape === 'fox' || shape === 'crown') {
        expect(html).toMatch(/data-accent="(?:fox|crown)".*clip-path="url\(#botClip_/);
      }
    }

    // Verify all 22 shapes render at size=104 without error
    for (const entry of BOT_SHAPES) {
      const html = renderToStaticMarkup(
        React.createElement(GeminiBot3D, { shape: entry.id, finish: 'cobalt_glass', mood: 'idle', size: 104 }),
      );
      expect(html).toContain(`data-shape="${entry.id}"`);
    }

    // Unique <defs> IDs across sibling bots
    const pairHtml = renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(GeminiBot3D, { shape: 'orb', finish: 'cobalt_glass', size: 104 }),
        React.createElement(GeminiBot3D, { shape: 'gem', finish: 'emerald_crystal', size: 104 }),
      ),
    );
    const clipIds = [...pairHtml.matchAll(/<clipPath id="([^"]+)"/g)].map((m) => m[1]);
    expect(clipIds.length).toBeGreaterThanOrEqual(4);
    expect(new Set(clipIds).size).toBe(clipIds.length);
  });

  it('maps extended backend run statuses and renders PetCompanion at 104px with status pill', () => {
    expect(PET_IDLE_SLEEP_MS).toBe(45_000);
    expect(PET_CELEBRATE_MS).toBe(2_200);

    expect(mapPetMood(null)).toBe('idle');
    expect(
      mapPetMood({
        bot_id: 'b1',
        bot_name: 'Gemini',
        avatar: null,
        mood: 'idle',
        run: { id: 'r1', conversation_id: 'c1', status: 'queued' },
        latest_reply: null,
        computer_active: false,
        computer_visible: false,
      }),
    ).toBe('thinking');
    expect(
      mapPetMood({
        bot_id: 'b1',
        bot_name: 'Gemini',
        avatar: null,
        mood: 'idle',
        run: { id: 'r1', conversation_id: 'c1', status: 'retrying' },
        latest_reply: null,
        computer_active: false,
        computer_visible: false,
      }),
    ).toBe('thinking');
    expect(
      mapPetMood({
        bot_id: 'b1',
        bot_name: 'Gemini',
        avatar: null,
        mood: 'idle',
        run: { id: 'r1', conversation_id: 'c1', status: 'waiting_handover' },
        latest_reply: null,
        computer_active: false,
        computer_visible: false,
      }),
    ).toBe('waiting');
    expect(
      mapPetMood({
        bot_id: 'b1',
        bot_name: 'Gemini',
        avatar: null,
        mood: 'idle',
        run: { id: 'r1', conversation_id: 'c1', status: 'interrupted' },
        latest_reply: null,
        computer_active: false,
        computer_visible: false,
      }),
    ).toBe('error');
    expect(
      mapPetMood({
        bot_id: 'b1',
        bot_name: 'Gemini',
        avatar: null,
        mood: 'working',
        run: { id: 'r1', conversation_id: 'c1', status: 'running' },
        latest_reply: null,
        computer_active: true,
        computer_visible: true,
      }),
    ).toBe('working');
    expect(
      mapPetMood({
        bot_id: 'b1',
        bot_name: 'Gemini',
        avatar: null,
        mood: 'sleeping',
        run: null,
        latest_reply: null,
        computer_active: false,
        computer_visible: false,
      }),
    ).toBe('sleeping');

    const petHtml = renderToStaticMarkup(
      React.createElement(PetCompanion, {
        initialPet: {
          bot_id: 'bot_koordinator',
          bot_name: 'Gemini',
          avatar: { shape: 'cat', finish: 'gemini_rainbow' },
          mood: 'idle',
          run: null,
          latest_reply: null,
          computer_active: false,
          computer_visible: false,
        },
      }),
    );
    expect(petHtml).toContain('data-testid="pet-companion-stage"');
    expect(petHtml).toContain('data-testid="pet-status-pill"');
    expect(petHtml).toContain('width="104"');
    expect(petHtml).toContain('height="104"');
    expect(petHtml).toContain('Ready');
    expect(petHtml.toLowerCase()).not.toContain('<select');

    const longReplyPetHtml = renderToStaticMarkup(
      React.createElement(PetCompanion, {
        initialPet: {
          bot_id: 'bot_koordinator',
          bot_name: 'UltraLongCoordinatorBotNameWithExtraCharactersToTestTruncation',
          avatar: { shape: 'cat', finish: 'gemini_rainbow' },
          mood: 'happy',
          run: { id: 'r_done', conversation_id: 'c1', status: 'completed' },
          latest_reply: {
            conversation_id: 'c1',
            preview: 'Completed **all checks** cleanly.',
            created_at: '2026-12-01T13:00:00Z',
          },
          computer_active: false,
          computer_visible: false,
        },
      }),
    );
    expect(longReplyPetHtml).toContain('data-testid="pet-speech-bubble"');
    expect(longReplyPetHtml).toContain('class="pet-bubble-title-name"');
    expect(longReplyPetHtml).toContain('class="pet-bubble-title-verb"> replied</span>');
    expect(longReplyPetHtml).toContain('class="pet-dock-btn pet-dock-studio-btn"');
  });
});

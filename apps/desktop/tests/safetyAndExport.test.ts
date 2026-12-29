import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { collectWorkspacePaths, scanContentForRisks } from '../src/lib/safetyGuard';
import { buildSafeResearchExportHtml } from '../src/lib/exportHtml';
import {
  ComputerOverlay,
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
import { characterSize, CHARACTER_CLIPS } from '../src/components/CharacterStudio';

describe('AUTO companion sizing and real clips', () => {
  it('bounds size, rejects invalid numeric sizes, and rounds zoom', () => {
    expect(characterSize(-200)).toBe(104);
    expect(characterSize(900)).toBe(300);
    expect(characterSize(221.7)).toBe(222);
    expect(characterSize(Number.NaN)).toBe(224);
    expect(characterSize(Number.POSITIVE_INFINITY)).toBe(224);
  });
  it('exposes only clips in the bundled GLB', () => {
    const asset=fs.readFileSync(path.resolve(process.cwd(),'public/companions/B1-AUTO.glb'));
    const doc=JSON.parse(asset.subarray(20,20+asset.readUInt32LE(12)).toString('utf8'));
    const clips=new Set(doc.animations.map((clip: {name:string})=>clip.name));
    expect(CHARACTER_CLIPS.every(clip=>clips.has(clip))).toBe(true);
  });
});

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

describe('ComputerOverlay Glow Suppression, Phase Label & Multi-Monitor Coords', () => {
  it('always disables full-screen border glow and keys labels off phase', () => {
    expect(normalizeOverlayGlow({ active: true, phase: 'planning', glow_mode: 'blue' })).toBe('none');
    expect(normalizeOverlayGlow({ active: true, phase: 'executing', glow_mode: 'rainbow' })).toBe('none');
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
  it('coerces ComputerOverlay state to none glow regardless of glow_mode', () => {
    expect(normalizeOverlayGlow({ active: false, phase: 'idle', glow_mode: 'blue' })).toBe('none');
    expect(normalizeOverlayGlow({ active: false, phase: 'done', glow_mode: 'blue' })).toBe('none');
    expect(normalizeOverlayGlow({ active: false, phase: 'executing', glow_mode: 'rainbow' })).toBe('none');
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

  it('leaves the native pointer alone and places one click receipt in monitor CSS coordinates', () => {
    expect(computeOverlayCursorPosition({
      cursor_x: 90, cursor_y: 45, capture_origin_x: -1620, capture_origin_y: 60,
      capture_scale: 0.5, mon_x: -1920, mon_y: 0, mon_scale: 1.5,
    })).toEqual({ cssX: 320, cssY: 100, showCursor: true });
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
          click_at_ms: Date.now(),
          active_bot_name: 'Gemini',
          updated_at: '2026-12-01T11:00:00Z',
        },
      }),
    );

    expect(html).toContain('data-testid="computer-overlay-root"');
    expect(html).toContain('data-glow="none"');
    expect(html).not.toContain('glow-blue');
    expect(html).not.toContain('glow-rainbow');
    expect(html).not.toContain('data-testid="computer-overlay-cursor"');
    expect(html).not.toMatch(/cursor-comet|cursor-pointer-svg|cursor-bot-tag|speculative-ring/);
    expect(html).toContain('left:360px;top:280px');
    expect(html.match(/data-testid="cursor-click-ripple"/g)).toHaveLength(1);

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
    expect(rawOverlayHtml).not.toContain('computer-overlay-hud');
    expect(rawOverlayHtml).not.toContain('Atlas');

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
    expect(zeroHtml).not.toContain('data-testid="computer-overlay-cursor"');
    expect(zeroHtml).not.toContain('data-testid="cursor-click-ripple"');
    expect(zeroHtml).not.toContain('data-testid="multi-agent-cursor"');

    // Multi-agent silent computer_use renders distinct color-coded Skydive cursors + badges + colored click ripple
    const multiNow = Date.now();
    const multiHtml = renderToStaticMarkup(
      React.createElement(ComputerOverlay, {
        initialState: {
          active: true,
          phase: 'executing',
          mon_x: 0,
          mon_y: 0,
          mon_scale: 1,
          agent_cursors: [
            {
              agent_id: 'spark',
              agent_name: 'Spark',
              color: '#00E5A0',
              x: 240,
              y: 190,
              action: 'click',
              click_at_ms: multiNow,
              label: 'Opening Chrome',
              updated_at_ms: multiNow,
            },
            {
              agent_id: 'executor',
              agent_name: 'Executor',
              color: '#3B82F6',
              x: 620,
              y: 340,
              action: 'type',
              click_at_ms: 0,
              label: 'Editing code',
              updated_at_ms: multiNow,
            },
            {
              agent_id: 'reviewer',
              agent_name: 'Reviewer',
              color: '#F59E0B',
              x: 940,
              y: 220,
              action: 'move',
              click_at_ms: 0,
              label: 'Checking tests',
              updated_at_ms: multiNow,
            },
          ],
        },
      }),
    );
    expect(multiHtml.match(/data-testid="multi-agent-cursor"/g)).toHaveLength(3);
    expect(multiHtml).toContain('data-agent-color="#00E5A0"');
    expect(multiHtml).toContain('data-agent-color="#3B82F6"');
    expect(multiHtml).toContain('data-agent-color="#F59E0B"');
    expect(multiHtml).toContain('Opening Chrome');
    expect(multiHtml).toContain('Editing code');
    expect(multiHtml).toContain('Checking tests');
    expect(multiHtml).toContain('dd-multi-agent-ripple');
  });

  it('enforces native pointer ownership, one-shot ripple, and WebView2-safe Pet dock styling in studio.css', () => {
    const cssPath = path.resolve(__dirname, '../src/styles/studio.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    expect(css).not.toMatch(/\.computer-overlay-cursor|\.cursor-comet|\.computer-overlay-edge-frame/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*width:\s*33\.6px/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*margin:\s*-16\.8px 0 0 -16\.8px/);
    expect(css).toMatch(/\.cursor-click-ripple\s*\{[^}]*1 forwards/);
    expect(css).not.toMatch(/\.cursor-click-ripple\s*\{[^}]*infinite/);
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
        expect(html).not.toContain('r="47"');
        expect(html).not.toContain('r="44"');
        expect(html).not.toContain('stroke-dasharray');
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

  it('renders a 104px bot avatar when Spark is explicitly selected', () => {
    vi.stubGlobal('localStorage', {getItem: (key: string) =>
      key === 'minis.character.1' ? JSON.stringify({model:'Spark'}) : null});
    try {
      const spark = renderToStaticMarkup(React.createElement(PetCompanion));
      expect(spark).toContain('width="104"');
      expect(spark).toContain('height="104"');
      expect(spark).not.toContain('Hear AUTO');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps backend statuses and keeps built-in AUTO active after another bot runs', () => {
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
    expect(petHtml).toContain('auto-stage');
    expect(petHtml).toContain('Hear AUTO');
    expect(petHtml).toContain('Loading AUTO');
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

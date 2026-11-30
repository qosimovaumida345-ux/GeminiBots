import { describe, expect, it } from 'vitest';
import { collectWorkspacePaths, scanContentForRisks } from '../src/lib/safetyGuard';
import { buildSafeResearchExportHtml } from '../src/lib/exportHtml';
import {
  computeOverlayCursorPosition,
  getOverlayPhaseLabel,
  normalizeOverlayGlow,
} from '../src/components/ComputerOverlay';
import { buildClipboardMicroReply } from '../src/components/PetCompanion';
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
});

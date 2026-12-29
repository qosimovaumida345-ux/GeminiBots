import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AdminLiveRoutingPanel } from '../src/components/AdminLiveRoutingPanel';
import { GeminiBot3D, type BotMood } from '../src/components/GeminiBot3D';
import { SettingsView } from '../src/components/SettingsView';
import { SnowfallOverlay } from '../src/components/SnowfallOverlay';
import { I18nProvider } from '../src/lib/i18n';
import { RuntimeApiClient } from '../src/lib/runtime';
import { THEME_CHANGED_EVENT, THEME_STORAGE_KEY } from '../src/lib/theme';

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '../..');

describe('v1.7.3 Opal Theme Consistency, Calm Status Pills, Theme Broadcast & Brand Icon Sync', () => {
  it('removes hardcoded #202026 !important and themes .model-popover / .model-popover-up with Opal CSS tokens and non-clipping scroll box', () => {
    const css = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/styles/studio.css'), 'utf8');
    expect(css).not.toContain('#202026 !important');

    const baseMatch = css.match(/\.model-popover\s*\{([^}]+)\}/);
    expect(baseMatch).not.toBeNull();
    expect(baseMatch![1]).toContain('background: var(--surface-elevated);');
    expect(baseMatch![1]).toContain('border: 1px solid var(--border-strong);');
    expect(baseMatch![1]).toContain('box-shadow: var(--opal-shadow-md);');
    expect(baseMatch![1]).toContain('display: flex;');
    expect(baseMatch![1]).toContain('flex-direction: column;');
    expect(baseMatch![1]).toContain('460px');

    const upMatch = css.match(/\.model-popover\.model-popover-up\s*\{([^}]+)\}/);
    expect(upMatch).not.toBeNull();
    expect(upMatch![1]).toContain('background: var(--surface-elevated);');
    expect(upMatch![1]).toContain('box-shadow: var(--opal-shadow-md);');
    expect(upMatch![1]).not.toContain('#202026');

    const itemHover = css.match(/\.model-popover-item:hover\s*\{([^}]+)\}/);
    expect(itemHover).not.toBeNull();
    expect(itemHover![1]).toContain('var(--surface-muted)');

    const itemActive = css.match(/\.model-popover-item\.active\s*\{([^}]+)\}/);
    expect(itemActive).not.toBeNull();
    expect(itemActive![1]).toContain('var(--accent-blue-soft)');

    // Winter dark navy overrides must not leak into Light mode.
    expect(css).not.toMatch(/^\[data-winter-theme='true'\]\s+\.sidebar\s*\{/m);
    expect(css).not.toMatch(/^\[data-winter-theme='true'\]\s+\.composer-shell\s*\{/m);
    expect(css).toContain("[data-theme='dark'][data-winter-theme='true'] .sidebar");
    expect(css).toContain("[data-theme='light'][data-winter-theme='true'] .composer-shell");

    // In-app cards/bars must not leak hardcoded dark fills behind var(--text).
    for (const sel of [
      /\.slash-menu\s*\{([^}]+)\}/,
      /\.window-snap-popover\s*\{([^}]+)\}/,
      /\.inline-ai-diff-bar\s*\{([^}]+)\}/,
      /\.conflict-side\s*\{([^}]+)\}/,
      /\.image-gen-card\s*\{([^}]+)\}/,
      /\.phone-dock-card\s*\{([^}]+)\}/,
      /\.voice-live-bar\s*\{([^}]+)\}/,
    ]) {
      const m = css.match(sel);
      expect(m, `Expected CSS block ${sel}`).not.toBeNull();
      expect(m![1]).toMatch(/background:\s*var\(--/);
    }

    // Light-mode auto-stage bubble stays clipped within window padding on both edges.
    expect(css).toContain('.auto-stage .pet-bubble { position:absolute; top:4px; left:8px; right:8px; width:auto; }');
  });

  it('replaces yellow badge warn pills with calm Opal pills for Admin Console, Revoked, and DISABLED', () => {
    const settingsSrc = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'src/components/SettingsView.tsx'),
      'utf8',
    );
    expect(settingsSrc).not.toContain('<span className="badge warn">Admin Console</span>');
    expect(settingsSrc).toContain('<span className="admin-subtle-pill">Admin Console</span>');
    expect(settingsSrc).not.toContain('<span className="badge warn">Revoked</span>');
    expect(settingsSrc).toContain('<span className="badge danger">Revoked</span>');

    const routingSrc = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'src/components/AdminLiveRoutingPanel.tsx'),
      'utf8',
    );
    expect(routingSrc).not.toContain('<span className="badge warn">DISABLED</span>');
    expect(routingSrc).toContain('<span className="badge danger">DISABLED</span>');

    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' });
    const adminHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          client,
          workspaceRoot: 'C:/repo',
          globalSystemPrompt: '',
          workspaceSystemPrompt: '',
          fontMode: 'sans',
          fontSize: '14px',
          reducedMotion: false,
          googleAuthStatus: { signed_in: true, user: { name: 'Kai', email: 'kai@example.com' } },
          cloudAccount: { authenticated: true, is_admin: true, plan_code: 'ultra', plan_name: 'Ultra' } as any,
          onOpenGoogleAuth: () => {},
          onRefreshCloudAccount: async () => {},
          onCloudAccountUpdated: () => {},
          onSavePrompt: async () => {},
          onChangeAppearance: async () => {},
        }),
      ),
    );
    expect(adminHtml).toContain('class="admin-subtle-pill">Admin Console<');
    expect(adminHtml).not.toContain('class="badge warn">Admin Console<');

    const routingHtml = renderToStaticMarkup(
      React.createElement(AdminLiveRoutingPanel, { client }),
    );
    expect(routingHtml).not.toContain('class="badge warn">DISABLED<');
  });

  it('keeps SnowfallOverlay strictly pointer-events:none and broadcasts theme-changed via Tauri event bridge', async () => {
    const html = renderToStaticMarkup(React.createElement(SnowfallOverlay, {}));
    expect(html).toContain('pointer-events:none');
    expect(html).toContain('aria-hidden="true"');

    const attrs = new Map<string, string>();
    const store = new Map<string, string>();
    const emitMock = vi.fn(async () => {});
    const origDoc = (globalThis as any).document;
    const origWin = (globalThis as any).window;
    vi.resetModules();
    vi.doMock('@tauri-apps/api/event', () => ({ emit: emitMock, listen: vi.fn(async () => () => {}) }));
    (globalThis as any).document = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
      },
    };
    (globalThis as any).window = {
      __TAURI_INTERNALS__: {},
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
    try {
      const freshTheme = await import('../src/lib/theme');
      expect(freshTheme.persistTheme('dark')).toBe('dark');
      expect(store.get(THEME_STORAGE_KEY)).toBe('dark');
      await vi.waitFor(() => {
        expect(emitMock).toHaveBeenCalledWith(THEME_CHANGED_EVENT, {
          theme: 'dark',
          resolved: 'dark',
        });
      });
    } finally {
      vi.doUnmock('@tauri-apps/api/event');
      if (origDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDoc;
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }
  });

  it('syncs apps/web/public/logo.png, 7-res icon.ico, and Android adaptive launcher icons with the 3-pebble Opal icon.png', () => {
    const repoRoot = REPO_ROOT;
    const desktopIcon = path.join(repoRoot, 'apps/desktop/src-tauri/icons/icon.png');
    const desktopIco = path.join(repoRoot, 'apps/desktop/src-tauri/icons/icon.ico');
    const webLogo = path.join(repoRoot, 'apps/web/public/logo.png');
    const androidFgPng = path.join(
      repoRoot,
      'apps/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground_art.png',
    );
    const androidBgXml = path.join(
      repoRoot,
      'apps/android/app/src/main/res/drawable/ic_launcher_background.xml',
    );

    expect(sha256(webLogo)).toBe(sha256(desktopIcon));

    const icoBuf = fs.readFileSync(desktopIco);
    expect(icoBuf.readUInt16LE(0)).toBe(0);
    expect(icoBuf.readUInt16LE(2)).toBe(1);
    const count = icoBuf.readUInt16LE(4);
    const dims: number[] = [];
    for (let i = 0; i < count; i++) {
      const w = icoBuf[6 + 16 * i] || 256;
      const h = icoBuf[7 + 16 * i] || 256;
      const off = icoBuf.readUInt32LE(18 + 16 * i);
      expect(w).toBe(h);
      expect(icoBuf.subarray(off, off + 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
      dims.push(w);
    }
    expect(dims).toEqual([16, 24, 32, 48, 64, 128, 256]);

    expect(fs.existsSync(androidFgPng)).toBe(true);
    expect(fs.readFileSync(androidBgXml, 'utf8')).toContain('#FFE3E3FD');
  });

  it('removes both rotating dashed orbital rings from GeminiBot3D across moods and Spark finish', () => {
    const botSrc = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'src/components/GeminiBot3D.tsx'),
      'utf8',
    );
    expect(botSrc).not.toContain('auraRingRef');
    expect(botSrc).not.toContain('auraRingInnerRef');
    expect(botSrc).not.toContain('strokeDasharray');

    const moods: BotMood[] = ['idle', 'thinking', 'working', 'listening', 'happy', 'sleeping'];
    for (const mood of moods) {
      const html = renderToStaticMarkup(
        React.createElement(GeminiBot3D, {
          shape: 'squircle',
          finish: 'gemini_rainbow',
          mood,
          size: 136,
          celebrating: mood === 'happy',
        }),
      );
      expect(html).not.toContain('stroke-dasharray');
      expect(html).not.toContain('r="47"');
      expect(html).not.toContain('r="44"');
    }
  });
});

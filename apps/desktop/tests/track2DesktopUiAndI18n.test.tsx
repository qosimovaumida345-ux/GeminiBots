import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EN_STRINGS,
  RU_STRINGS,
  UZ_STRINGS,
  translate,
} from '../src/lib/i18n';
import {
  RuntimeApiClient,
  mergeBrowserProfilesById,
  type BrowserProfileRecord,
} from '../src/lib/runtime';
import { BrowserDockBar } from '../src/components/BrowserDockBar';
import { MissionControlView } from '../src/components/MissionControlView';
import { WorkbenchToolsDrawer } from '../src/components/WorkbenchToolsDrawer';
import { AnalyticsView } from '../src/components/AnalyticsView';
import { ExtensionsView, SchedulesView } from '../src/components/SecondaryViews';
import { SettingsView } from '../src/components/SettingsView';
import { WindowTitleBar } from '../src/components/WindowTitleBar';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('Track 2 — i18n parity, English cleanup, CSS, icons, browser UI & lifecycle fixes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains exact EN / UZ / RU dictionary key parity, clean English strings, and proper Uzbek orthography', () => {
    const enKeys = Object.keys(EN_STRINGS).sort();
    const uzKeys = Object.keys(UZ_STRINGS).sort();
    const ruKeys = Object.keys(RU_STRINGS).sort();

    expect(uzKeys).toEqual(enKeys);
    expect(ruKeys).toEqual(enKeys);

    // Zero Tekin / '/kun' leaks in English dictionary
    for (const [k, v] of Object.entries(EN_STRINGS)) {
      expect(v, `Unexpected Tekin leak in EN_STRINGS[${k}]`).not.toMatch(/tekin/i);
      expect(v, `Unexpected /kun leak in EN_STRINGS[${k}]`).not.toMatch(/\/kun\b/i);
    }

    // Localized languageTitle per locale (never mixed 'Language / Til / Язык')
    expect(translate('en', 'settings.languageTitle')).toBe('Language');
    expect(translate('uz', 'settings.languageTitle')).toBe('Til');
    expect(translate('ru', 'settings.languageTitle')).toBe('Язык');

    // Proper Uzbek apostrophes (oʻ / gʻ)
    const uzJoined = Object.values(UZ_STRINGS).join('\n');
    expect(uzJoined).toContain('Soʻrash');
    expect(uzJoined).toContain('Toʻliq');
    expect(uzJoined).toContain('Toʻxtatish');
    expect(uzJoined).toContain('Koʻrish');
    expect(uzJoined).toContain('oʻqimoqda');
    expect(uzJoined).toContain('Yoʻlni');
    expect(uzJoined).toContain('Oʻrnatish');
    expect(uzJoined).toContain('Roʻyxatdan');
    expect(uzJoined).toContain('oʻchirish');
    expect(uzJoined).toContain('yoʻq');
    expect(uzJoined).toContain('toʻgʻridan-toʻgʻri');
    expect(uzJoined).toContain('Toʻrtburchak');
    expect(uzJoined).toContain('Qoʻlda');
  });

  it('keeps repo UI invariants: zero native <select> tags and clean ringless GeminiBot3D', () => {
    const srcFiles = collectFiles(path.resolve(process.cwd(), 'src'));
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content.toLowerCase(), `Native <select found in ${file}`).not.toContain('<select');
    }
    const bot3d = readSrc('src/components/GeminiBot3D.tsx');
    expect(bot3d).not.toContain('auraRingRef');
    expect(bot3d).not.toContain('auraRingInnerRef');
    expect(bot3d).not.toContain('strokeDasharray');
  });

  it('removes Tekin /kun leaks from SettingsView English UI & Cloud service files', () => {
    const billingSrc = readSrc('../../services/cloud/src/billing.ts');
    expect(billingSrc).not.toContain("priceLabel: 'Tekin'");
    expect(billingSrc).toContain("priceLabel: 'Free'");

    const cloudAppSrc = readSrc('../../services/cloud/src/app.ts');
    expect(cloudAppSrc).not.toContain('joriy tarifingizda ochiq emas');
    expect(cloudAppSrc).not.toContain('Bulut vazifasi boshlandi');
    expect(cloudAppSrc).not.toContain('Oylik kredit limiti yetarli emas');
    expect(cloudAppSrc).toContain('is not enabled on your current plan');
    expect(cloudAppSrc).toContain('Cloud task started');
    expect(cloudAppSrc).toContain('Insufficient monthly credit limit');

    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const html = renderToStaticMarkup(
      React.createElement(SettingsView, {
        client,
        workspaceRoot: null,
        globalSystemPrompt: '',
        workspaceSystemPrompt: '',
        fontMode: 'sans',
        fontSize: '14px',
        reducedMotion: false,
        googleAuthStatus: null,
        cloudAccount: {
          authenticated: true,
          is_admin: true,
          plan_code: 'basic',
          plan_name: 'Basic',
        } as any,
        onCheckUpdates: async () => {},
        onInstallUpdate: async () => {},
        onTogglePet: () => {},
        onChangeVoice: async () => {},
        onOpenGoogleAuth: () => {},
        onRefreshCloudAccount: async () => {},
        onCloudAccountUpdated: () => {},
        onSavePrompt: async () => {},
        onChangeAppearance: async () => {},
      }),
    );
    expect(html).not.toContain('Tekin');
    expect(html).not.toContain('tokens/kun');
    expect(html).not.toContain('images/kun');
    expect(html).toContain('Free');
    expect(html).toContain('tokens/day');
    expect(html).toContain('images/day');
    expect(translate('en', 'settings.basicFree')).toBe('Basic (Free)');
    expect(translate('uz', 'settings.basicFree')).toBe('Basic (Bepul)');
    expect(translate('ru', 'settings.basicFree')).toBe('Basic (Бесплатно)');
    expect(html).toContain('data-testid="settings-browser-search-input"');

    const settingsSrc = readSrc('src/components/SettingsView.tsx');
    expect(settingsSrc).not.toContain("price_label: 'Tekin'");
    expect(settingsSrc).not.toContain('Basic (Tekin)');
    expect(settingsSrc).not.toContain('} tokens/kun');
    expect(settingsSrc).not.toContain('images/kun');
    expect(settingsSrc).toContain("t('settings.basicFree')");
    expect(settingsSrc).toContain("voiceName = 'noelle'");
  });

  it('wires browser tabs, snapshot-refs, picker URL, verify-ui params, and profile merging by id', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const body = init?.body ? String(init.body) : undefined;
      calls.push({ url, method, body });
      if (url.endsWith('/api/browser/verify-ui')) {
        return new Response(JSON.stringify({ verify: { ok: true, url: 'http://127.0.0.1:5173' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, tabs: [{ id: 'tab_1', title: 'App', url: 'http://127.0.0.1:5173', active: true }], refs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:49999/', token: 't' });
    expect(client.baseUrl).toBe('http://127.0.0.1:49999');

    await client.listBrowserTabs();
    await client.switchBrowserTab('tab_2');
    await client.newBrowserTab('https://example.com');
    await client.closeBrowserTab('tab_2');
    await client.browserSnapshotRefs({ profile_id: 'prof_work', url: 'http://127.0.0.1:5173' });
    await client.startElementPicker({ url: 'http://127.0.0.1:5173' });
    await client.verifyBrowserUi({
      url: 'http://127.0.0.1:5173',
      workspace_root: 'C:/repo',
      viewports: ['desktop', 'mobile'],
    });

    expect(calls[0]).toMatchObject({ url: 'http://127.0.0.1:49999/api/browser/tabs', method: 'GET' });
    expect(JSON.parse(calls[1].body || '{}')).toEqual({ target_id: 'tab_2' });
    expect(JSON.parse(calls[2].body || '{}')).toEqual({ url: 'https://example.com' });
    expect(JSON.parse(calls[3].body || '{}')).toEqual({ target_id: 'tab_2' });
    expect(calls[4].url).toBe('http://127.0.0.1:49999/api/browser/snapshot-refs');
    expect(JSON.parse(calls[5].body || '{}')).toEqual({ url: 'http://127.0.0.1:5173' });
    expect(calls[6].url).toBe('http://127.0.0.1:49999/api/browser/verify-ui');
    expect(JSON.parse(calls[6].body || '{}')).toEqual({
      url: 'http://127.0.0.1:5173',
      workspace_root: 'C:/repo',
      viewports: ['desktop', 'mobile'],
    });

    const studioProfiles: BrowserProfileRecord[] = [
      { id: 'prof_work', name: 'Work', kind: 'work', user_data_dir: '', last_url: null, created_at: '', updated_at: '' },
      { id: 'prof_clone_1', name: 'Chrome Clone', kind: 'user_chrome_clone', user_data_dir: 'C:/safe', last_url: null, created_at: '', updated_at: '' },
    ];
    const detected: BrowserProfileRecord[] = [
      { id: 'prof_chrome_default', name: 'Default Chrome', kind: 'chrome', user_data_dir: 'C:/chrome', last_url: null, is_detected: true, created_at: '', updated_at: '' },
      { id: 'prof_work', name: 'Work Updated', kind: 'work', user_data_dir: 'C:/work', last_url: null, created_at: '', updated_at: '' },
    ];
    const merged = mergeBrowserProfilesById(studioProfiles, detected);
    expect(merged.map((p) => p.id)).toEqual(['prof_work', 'prof_clone_1', 'prof_chrome_default']);
    expect(merged[0].name).toBe('Work Updated');

    await client.smartConnectBrowser({ profile_id: 'prof_chrome_default', side_by_side: true });
    await client.allowBrowserSession({ profile_id: 'prof_chrome_default', persist: false });
    expect(calls.some((c) => c.url.endsWith('/api/browser/smart-connect'))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/api/browser/session-allow'))).toBe(true);
  });

  it('fixes CSS variables/classes, Mission Control layout/title, duplicate icons, loading guards, and dynamic baseUrl', () => {
    const css = readSrc('src/styles/studio.css');
    for (const token of [
      '--accent:',
      '--text-primary:',
      '.command-palette-backdrop',
      '.command-palette-label',
      '.command-palette-desc',
      '.hero-status-pill',
      '.markdown-body',
      '.inline-diff-bar',
      '.git-conflicts-section',
      '.kbd-hint',
      '.voice-error-text',
      '.bot-sleep-z-glyphs',
      '.main-scroll',
      '.content-wrap',
      '.sidebar-mobile-backdrop',
    ]) {
      expect(css, `Missing CSS rule ${token}`).toContain(token);
    }

    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:55999', token: 'tok' });

    const missionHtml = renderToStaticMarkup(
      React.createElement(MissionControlView, { client, workspaceRoot: null }),
    );
    expect(missionHtml).toContain('view-scroll');
    expect(missionHtml).toContain('view-container');
    expect(missionHtml).toContain('data-testid="mission-cloud-health-card"');
    expect(missionHtml).toContain('data-testid="mission-cloud-health-btn"');

    const embeddedDrawerHtml = renderToStaticMarkup(
      React.createElement(WorkbenchToolsDrawer, {
        client,
        workspaceRoot: null,
        open: true,
        embedded: true,
        initialTab: 'api',
        onClose: () => {},
        onSendPrompt: () => {},
      }),
    );
    expect(embeddedDrawerHtml).not.toContain('data-testid="workbench-close-btn"');
    expect(embeddedDrawerHtml).toContain('http://127.0.0.1:55999/healthz');

    const standaloneDrawerHtml = renderToStaticMarkup(
      React.createElement(WorkbenchToolsDrawer, {
        client,
        workspaceRoot: null,
        open: true,
        embedded: false,
        onClose: () => {},
        onSendPrompt: () => {},
      }),
    );
    expect(standaloneDrawerHtml).toContain('data-testid="workbench-close-btn"');

    const dockHtml = renderToStaticMarkup(
      React.createElement(BrowserDockBar, { client, workspaceRoot: null }),
    );
    expect(dockHtml).toContain('data-testid="browser-profile-select"');
    expect(dockHtml).toContain('browser-profile-strip');
    expect(dockHtml).toContain('data-testid="browser-session-status-banner"');
    expect(dockHtml).toContain('data-testid="browser-snapshot-refs-btn"');
    expect(dockHtml).toContain('data-testid="browser-new-tab-btn"');

    const extHtml = renderToStaticMarkup(
      React.createElement(ExtensionsView, { client, workspaceRoot: null, initialTab: 'free_apis' }),
    );
    expect(extHtml).toContain('http://127.0.0.1:55999/healthz');

    const schedHtml = renderToStaticMarkup(
      React.createElement(SchedulesView, { client, workspaceRoot: null }),
    );
    expect(schedHtml).toContain('Schedules');

    const appSrc = readSrc('src/App.tsx');
    expect(appSrc).toContain("view === 'mission'");
    expect(appSrc).toContain("t('titlebar.mission')");
    expect(appSrc).toContain('sidebar-mobile-backdrop');
    expect(appSrc).toContain('mobile-sidebar-toggle-btn');
    expect(appSrc).toContain('has-window-titlebar');
    expect(appSrc).not.toContain('mode-switch-dot');
    expect(css).toContain('.mobile-sidebar-toggle-btn');
    expect(translate('uz', 'mission.tabRuns')).toBe('Jarayonlar va toʻda');
    expect(translate('ru', 'settings.accountQuotaTitle')).toBe('Аккаунт и дневная квота');
    expect(translate('uz', 'effort.adaptive')).toBe('Moslashuvchan');

    const titlebarSrc = readSrc('src/components/WindowTitleBar.tsx');
    expect(titlebarSrc).not.toContain('titlebar-pet-btn');
    expect(titlebarSrc).toContain('unlistenFn');

    const codePanelSrc = readSrc('src/components/WorkspaceCodePanel.tsx');
    expect(codePanelSrc).toMatch(/if\s*\(!workspaceRoot\s*\|\|\s*!activeFilePath\)\s*\{\s*setLoading\(false\)/);

    const secondarySrc = readSrc('src/components/SecondaryViews.tsx');
    expect(secondarySrc).toContain('Promise.allSettled');

    const analyticsHtml = renderToStaticMarkup(
      React.createElement(AnalyticsView, { client, workspaceRoot: null }),
    );
    expect(analyticsHtml).toContain('data-testid="analytics-tab-overview"');
  });
});

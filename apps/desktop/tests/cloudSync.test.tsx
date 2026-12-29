import { describe, expect, it, vi } from 'vitest';
import { parseComposerSlashModes } from '../src/App';
import { translate } from '../src/lib/i18n';
import {
  APP_VERSION,
  RuntimeApiClient,
  formatUpdateNotesSummary,
  shouldRelaunchAfterTauriInstall,
} from '../src/lib/runtime';

describe('v1.0.7+ Durable Cloud Runs, Updater Polish & Offline Reconnect Auto-Sync', () => {
  it('reads APP_VERSION dynamically from package.json (1.7.4) and provides Cloud i18n labels in EN/UZ/RU', () => {
    expect(APP_VERSION).toBe('1.7.4');
    expect(
      formatUpdateNotesSummary('# Changelog\n\n## [1.4.2] - 2026-12-14\n### Seamless Update\n- **Fixed**: Clean notes `here`.'),
    ).toBe('Seamless Update · Fixed: Clean notes here.');
    expect(shouldRelaunchAfterTauriInstall('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe(false);
    expect(shouldRelaunchAfterTauriInstall('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe(true);
    expect(translate('en', 'composer.cloud')).toBe('Cloud');
    expect(translate('uz', 'composer.cloud')).toBe('Bulut');
    expect(translate('ru', 'composer.cloud')).toBe('Облако');
  });

  it('parses /cloud slash command while preserving default false for existing callers', () => {
    const withCloud = parseComposerSlashModes('/cloud Finish authentication API offline', {
      executionMode: 'plan_only',
      permissionProfile: 'ask_every_time',
      goalMode: false,
      boostMode: false,
      teamworkMode: false,
      swarmMode: false,
      councilMode: false,
      nightshiftMode: false,
      browserMode: false,
      computerMode: false,
      autoVerify: false,
    });
    expect(withCloud.cloudMode).toBe(true);
    expect(withCloud.executionMode).toBe('execute');
    expect(withCloud.cleanedPrompt).toBe('Finish authentication API offline');

    const withoutCloud = parseComposerSlashModes('Normal local task', {
      executionMode: 'execute',
      permissionProfile: 'auto_approve',
      goalMode: false,
      boostMode: false,
      teamworkMode: false,
      swarmMode: false,
      councilMode: false,
      nightshiftMode: false,
      browserMode: false,
      computerMode: false,
      autoVerify: false,
    });
    expect(withoutCloud.cloudMode).toBe(false);
  });

  it('routes cloud-run list, reconnect sync, and patch apply calls through RuntimeApiClient', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/cloud-runs/sync')) {
        return new Response(
          JSON.stringify({
            ok: true,
            report: { synced_runs: 1, synced_events: 4, completed_runs: ['run_1'], offline_errors: [] },
            cloud_runs: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/cloud-runs/crun_1/apply-patches')) {
        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.patch_ids).toEqual(['p_1']);
        return new Response(
          JSON.stringify({ ok: true, cloud_run_id: 'crun_1', applied_paths: ['src/a.ts'], pending_patches: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/cloud-runs/handoff')) {
        expect(init?.keepalive).toBe(true);
        return new Response(JSON.stringify({ ok: true, handed_off: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, cloud_runs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok_test' });
      const listed = await client.listCloudRuns('conv_1');
      expect(listed.ok).toBe(true);
      const synced = await client.syncCloudRuns();
      expect(synced.report.synced_events).toBe(4);
      const applied = await client.applyCloudPatches('crun_1', { patchIds: ['p_1'] });
      expect(applied.applied_paths).toEqual(['src/a.ts']);
      const handoff = await client.handoffActiveRunsToCloud(true);
      expect(handoff.handed_off).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

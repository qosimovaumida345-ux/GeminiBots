import { describe, expect, it, vi } from 'vitest';
import { parseComposerSlashModes } from '../src/App';
import { extractLiveToolTrace } from '../src/components/ActivityVisualizer';
import type { RunEvent } from '../src/lib/runtime';
import { translate } from '../src/lib/i18n';
import {
  APP_VERSION,
  RuntimeApiClient,
  formatUpdateNotesSummary,
  shouldRelaunchAfterTauriInstall,
} from '../src/lib/runtime';

describe('v1.0.7+ Durable Cloud Runs, Updater Polish & Offline Reconnect Auto-Sync', () => {
  it('reads APP_VERSION dynamically from package.json (1.7.8) and provides Cloud i18n labels in EN/UZ/RU', () => {
    expect(APP_VERSION).toBe('1.7.8');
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

describe('team run lifecycle', () => {
  const event = (run_id: string, kind: RunEvent['kind'], seq: number, id: string): RunEvent => ({
    run_id, kind, seq, tool_call_id: id, payload: { tool: 'read_file' },
    agent_id: null, artifact_id: null, summary: 'task', timestamp: '',
  });
  it('settles open tools on terminal or inactive runs without inventing success', () => {
    for (const status of ['run_failed', 'run_canceled', 'run_completed'] as const) {
      const events = [event('r1', 'tool_started', 1, 'a'), event('r1', status, 2, ''),
        event('r1', 'tool_started', 1, 'a'), event('r2', 'tool_started', 1, 'a')];
      expect(extractLiveToolTrace(events).map(s => s.status)).toEqual(['stopped', 'running']);
      expect(extractLiveToolTrace(events, true).map(s => s.status)).toEqual(['stopped', 'stopped']);
    }
  });
  it('reconciles simultaneous calls by id even when an earlier start has fallen out of the window', () => {
    const steps = extractLiveToolTrace([event('r', 'tool_started', 2, 'b'), event('r', 'tool_completed', 3, 'a')]);
    expect(steps.map(s => s.status)).toEqual(['running', 'ok']);
  });
  it('keeps quoted commands in the prompt from uploading a workspace or raising permissions', () => {
    const defaults = {
      executionMode: 'execute', permissionProfile: 'ask_every_time', goalMode: false,
      boostMode: false, teamworkMode: false, swarmMode: false, councilMode: false,
      nightshiftMode: false, browserMode: false, computerMode: false, autoVerify: false,
    } as const;
    const text = 'Explain these flags:\n/cloud /full /auto /computer';
    expect(parseComposerSlashModes('/teamwork ' + text, defaults)).toMatchObject({
      cloudMode: false, computerMode: false, teamworkMode: true,
      permissionProfile: 'ask_every_time', cleanedPrompt: text,
    });
    expect(parseComposerSlashModes('/teamwork /cloud compare', defaults))
      .toMatchObject({ cloudMode: true, teamworkMode: true });
  });
  it('keeps Teamwork and Cloud independently selectable with the same permission scope', () => {
    const result = parseComposerSlashModes('/cloud /teamwork review test coverage', {
      executionMode: 'execute', permissionProfile: 'ask_every_time', goalMode: false,
      boostMode: false, teamworkMode: false, swarmMode: false, councilMode: false,
      nightshiftMode: false, browserMode: false, computerMode: false, autoVerify: false,
    });
    expect(result).toMatchObject({ cloudMode: true, teamworkMode: true, permissionProfile: 'ask_every_time',
      cleanedPrompt: 'review test coverage' });
  });
});

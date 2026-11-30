import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  RuntimeApiClient,
  RuntimeApiError,
  type RunEvent,
  type RunFileDiffItem,
} from '../src/lib/runtime';
import { BrowserDockBar } from '../src/components/BrowserDockBar';
import {
  VisualDiffPanel,
  buildSplitRows,
  getDiffFileStatus,
  hasPostEditModification,
  parseUnifiedDiffHunks,
} from '../src/components/VisualDiffPanel';
import {
  ActionFilmstripDrawer,
  mergeFilmstripFrames,
} from '../src/components/ActionFilmstripDrawer';
import {
  WorkbenchToolsDrawer,
  type WorkbenchTabId,
  isSensitiveColumnName,
  isSqlPotentiallyMutating,
  maskSensitiveCellValue,
} from '../src/components/WorkbenchToolsDrawer';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function mockFetchSequence(
  handlers: Array<{
    status?: number;
    body: unknown;
    assert?: (url: string, init: RequestInit) => void;
  }>,
) {
  let idx = 0;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const h = handlers[Math.min(idx, handlers.length - 1)];
    idx += 1;
    h.assert?.(url, init);
    const status = h.status ?? 200;
    return new Response(JSON.stringify(h.body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;
  return calls;
}

describe('Wave 1 RuntimeApiClient endpoints & auth contracts', () => {
  it('appends token cleanly to getArtifactRawUrl for IDs and relative paths without leaking to external origins', () => {
    const client = new RuntimeApiClient({
      baseUrl: 'http://127.0.0.1:43111/',
      token: 'tok_secret_123',
    });
    expect(client.getArtifactRawUrl('art_1')).toBe(
      'http://127.0.0.1:43111/api/artifacts/art_1/raw?token=tok_secret_123',
    );
    expect(client.getArtifactRawUrl('/api/artifacts/art_2/raw')).toBe(
      'http://127.0.0.1:43111/api/artifacts/art_2/raw?token=tok_secret_123',
    );
    expect(client.getArtifactRawUrl('https://cdn.example.com/shot.png')).toBe(
      'https://cdn.example.com/shot.png',
    );
    expect(client.getArtifactRawUrl('')).toBe('');
    const noTok = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: '' });
    expect(noTok.getArtifactRawUrl('art_3')).toBe(
      'http://127.0.0.1:43111/api/artifacts/art_3/raw',
    );
  });

  it('calls browser profile, CDP session, handover, inspect, picker, verify & filmstrip routes accurately', async () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'abc' });
    const calls = mockFetchSequence([
      { body: { profiles: [{ id: 'prof_work', name: 'Work' }] } },
      { body: { profile: { id: 'prof_qa', name: 'QA', kind: 'custom' } } },
      { body: { ok: true, id: 'prof_qa' } },
      { body: { ok: true, session: { profile_id: 'prof_work', port: 9222 } } },
      { body: { ok: true, resumed_run_ids: ['run_1'] } },
      { body: { inspect: { active: true, console_errors: [], network_failures: [] } } },
      { body: { ok: true } },
      { body: { ok: true, active: true } },
      { body: { picked: { ok: true, active: false, picked: true, element: { selector: '#go' } } } },
      { body: { ok: true, active: false } },
      { body: { verify: { ok: true, url: 'http://127.0.0.1:5173' } } },
      { body: { run_id: 'run_1', frames: [] } },
      { body: { ok: true, closed: true } },
    ]);

    await client.listBrowserProfiles();
    await client.createBrowserProfile({ name: 'QA', browser_kind: 'custom' });
    await client.deleteBrowserProfile('prof_qa');
    await client.openBrowserSession({ profile_id: 'prof_work', url: 'http://127.0.0.1:5173', side_by_side: true });
    await client.resumeBrowserHandover({ run_id: 'run_1', notes: 'Logged in' });
    await client.inspectBrowserSession();
    await client.clearBrowserInspect();
    await client.startElementPicker({ target: 'main' });
    await client.getElementPickerResult('C:/repo');
    await client.stopElementPicker();
    await client.verifyBrowserUi({ url: 'http://127.0.0.1:5173', workspace_root: 'C:/repo' });
    await client.getRunFilmstrip('run_1');
    await client.closeBrowserSession();

    expect(calls[0].url).toBe('http://127.0.0.1:43111/api/browser/profiles');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer abc');
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ name: 'QA', kind: 'custom' });
    expect(calls[2].init.method).toBe('DELETE');
    expect(JSON.parse(String(calls[4].init.body))).toEqual({ run_id: 'run_1', note: 'Logged in' });
    expect(calls[8].url).toContain('/api/browser/picker/result?workspace_root=C%3A%2Frepo');
    expect(calls[11].url).toBe('http://127.0.0.1:43111/api/runs/run_1/filmstrip');
    expect(calls[12].url).toBe('http://127.0.0.1:43111/api/browser/session/close');
  });

  it('handles HTTP 409 conflict payload on undoRunChanges and resolves port->pid in killPort', async () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 't1' });
    mockFetchSequence([
      {
        status: 409,
        body: {
          ok: false,
          run_id: 'run_u',
          reverted: [],
          conflicts: [{ path: 'src/app.ts', error: 'User edited line 4 manually' }],
        },
      },
      {
        body: {
          ports: [{ port: 5173, pid: 4412, local_address: '127.0.0.1:5173', process_name: 'node.exe', is_preview: true }],
        },
      },
      {
        body: { ok: true, pid: 4412, process_name: 'node.exe' },
        assert: (_url, init) => {
          expect(JSON.parse(String(init.body))).toEqual({ pid: 4412 });
        },
      },
    ]);

    const undoRes = await client.undoRunChanges('run_u');
    expect(undoRes.ok).toBe(false);
    expect(undoRes.conflicts).toHaveLength(1);
    expect(undoRes.conflicts[0].path).toBe('src/app.ts');

    const killRes = await client.killPort({ port: 5173 });
    expect(killRes.ok).toBe(true);
    expect(killRes.pid).toBe(4412);
  });

  it('supports multipart FormData uploads without forcing application/json and handles DB 403 confirmation gate', async () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const calls = mockFetchSequence([
      {
        body: { document: { filename: 'budget.xlsx', format: 'xlsx', size_bytes: 12, text: 'Sheet1' } },
        assert: (_url, init) => {
          const hdrs = init.headers as Record<string, string>;
          expect(hdrs['Content-Type']).toBeUndefined();
          expect(hdrs.Authorization).toBe('Bearer tok');
        },
      },
      {
        status: 403,
        body: { error: 'CONFIRMATION_REQUIRED: Mutating SQL', requires_confirmation: true },
      },
      {
        body: { read_only: false, columns: [], rows: [], rows_affected: 1 },
      },
    ]);

    if (typeof File !== 'undefined' && typeof FormData !== 'undefined') {
      const f = new File([new Uint8Array([1, 2, 3])], 'budget.xlsx');
      const doc = await client.extractDocumentFile(f, { workspace_root: 'C:/ws' });
      expect(doc.document.filename).toBe('budget.xlsx');
      expect(calls[0].init.body).toBeInstanceOf(FormData);
    } else {
      await client.extractDocumentFile({ filename: 'budget.xlsx', base64: 'AQID' });
    }

    await expect(
      client.runDbQuery('dbc_1', 'DELETE FROM users WHERE id=1', false),
    ).rejects.toMatchObject({
      name: 'RuntimeApiError',
      status: 403,
      requires_confirmation: true,
    } satisfies Partial<RuntimeApiError>);

    const okRes = await client.runDbQuery('dbc_1', 'DELETE FROM users WHERE id=1', true);
    expect(okRes.rows_affected).toBe(1);
  });

  it('covers queue, rules, @context, CI, API tester, and .env Vault client routes', async () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const calls = mockFetchSequence([
      { body: { queue: [{ run_id: 'r2', position: 1 }] } },
      { body: { ok: true, removed: true, run_id: 'r2' } },
      { body: { exists: true, path: '.geminibots/rules.md', primary_path: '.geminibots/rules.md', content: 'rule' } },
      { body: { ok: true, path: '.geminibots/rules.md', bytes: 4 } },
      { body: { errors: [] } },
      { body: { has_git: true, branch: 'main', status: '', diff_stat: '', commits: [] } },
      { body: { host: '127.0.0.1', port: 3000, open: true, latency_ms: 2 } },
      { body: { repo: { owner: 'acme', repo: 'app', remote_url: '' }, workflows: [], auth_configured: true, runs: [] } },
      { body: { diagnosis: { run_id: 42, status: 'completed', conclusion: 'failure', failed_jobs: [], failed_steps: [], error_lines: [], workspace_hints: [], log_excerpt: '' } } },
      { body: { endpoints: [] } },
      { body: { id: 'h1', ok: true, method: 'GET', url: 'http://127.0.0.1:43111/healthz', status: 200, duration_ms: 4, headers: {}, body_json: { ok: true }, body_text: '{"ok":true}', created_at: '' } },
      { body: { history: [] } },
      { body: { ok: true, id: 'h1' } },
      { body: { overview: { workspace_root: 'C:/ws', files: [], vault_secrets: [], example_diff: { has_example: false, missing_in_example: [], missing_in_env: [] }, gitignore: { exists: true, protected: true, missing_rules: [] } } } },
      { body: { overview: { workspace_root: 'C:/ws', files: [], vault_secrets: [], example_diff: { has_example: true, missing_in_example: [], missing_in_env: [] }, gitignore: { exists: true, protected: true, missing_rules: [] } } } },
      { body: { key: 'STRIPE_KEY', value: 'sk_live_abc' } },
      { body: { report: { ok: true, findings: [], tracked_env_files: [], gitignore_protected: true } } },
      { body: { ok: true, hook_path: 'C:/ws/.git/hooks/pre-push' } },
    ]);

    await client.getRunQueue('conv_1');
    await client.cancelQueuedRun('r2');
    await client.getWorkspaceRules('C:/ws');
    await client.saveWorkspaceRules('C:/ws', 'rule');
    await client.getWorkspaceErrors('C:/ws');
    await client.getWorkspaceGit('C:/ws');
    await client.probePort(3000);
    await client.listCiRuns('C:/ws');
    await client.diagnoseCiRun(42, 'C:/ws');
    await client.discoverHttpEndpoints('C:/ws');
    await client.sendHttpRequest({ url: 'http://127.0.0.1:43111/healthz', method: 'GET' });
    await client.getHttpHistory('C:/ws');
    await client.deleteHttpHistory('h1');
    await client.getVaultEnv('C:/ws');
    await client.saveVaultEnv('C:/ws', [{ key: 'A', value: '1' }], '.env');
    await client.revealVaultEnvKey('C:/ws', 'STRIPE_KEY', '.env');
    await client.scanSecretLeaks('C:/ws');
    await client.togglePrePushHook('C:/ws', true);

    expect(calls).toHaveLength(18);
    expect(calls[0].url).toContain('/api/runs/queue?conversation_id=conv_1');
    expect(calls[8].url).toContain('/api/ci/runs/42/diagnose?workspace_root=C%3A%2Fws');
    expect(calls[14].init.method).toBe('PUT');
  });
});

describe('Wave 1 Modular Component Helpers (Diff, Filmstrip, DB SQL & Masking)', () => {
  it('parses unified diff hunks with accurate line numbers, split pairing, and file status badges', () => {
    const modifiedDiff: RunFileDiffItem = {
      run_id: 'r1',
      workspace_root: 'C:/ws',
      path: 'src/main.ts',
      existed_before: true,
      before: 'const a = 1;\nconst b = 2;\n',
      after: 'const a = 1;\nconst b = 99;\nconst c = 3;\n',
      current: 'const a = 1;\nconst b = 99;\nconst c = 3;\n',
      unified_diff: [
        '--- a/src/main.ts',
        '+++ b/src/main.ts',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 99;',
        '+const c = 3;',
      ].join('\n'),
      added_lines: 2,
      removed_lines: 1,
      reverted: false,
      tool_call_ids: ['tc1'],
      updated_at: '2026-11-30T10:00:00Z',
    };

    expect(getDiffFileStatus(modifiedDiff)).toBe('modified');
    expect(hasPostEditModification(modifiedDiff)).toBe(false);
    expect(hasPostEditModification({ ...modifiedDiff, current: '// manual edit\n' })).toBe(true);

    const hunks = parseUnifiedDiffHunks(modifiedDiff);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].lines).toEqual([
      { kind: 'ctx', oldNum: 1, newNum: 1, text: 'const a = 1;' },
      { kind: 'del', oldNum: 2, newNum: null, text: 'const b = 2;' },
      { kind: 'add', oldNum: null, newNum: 2, text: 'const b = 99;' },
      { kind: 'add', oldNum: null, newNum: 3, text: 'const c = 3;' },
    ]);

    const split = buildSplitRows(hunks[0].lines);
    expect(split).toHaveLength(3);
    expect(split[1].left?.text).toBe('const b = 2;');
    expect(split[1].right?.text).toBe('const b = 99;');
    expect(split[2].left).toBeNull();
    expect(split[2].right?.text).toBe('const c = 3;');

    const emptyCreated: RunFileDiffItem = {
      ...modifiedDiff,
      path: 'empty.txt',
      existed_before: false,
      before: '',
      after: '',
      unified_diff: '',
      added_lines: 0,
      removed_lines: 0,
    };
    expect(getDiffFileStatus(emptyCreated)).toBe('created');
    expect(parseUnifiedDiffHunks(emptyCreated)[0].lines[0].text).toContain('0-byte');
    expect(getDiffFileStatus({ ...modifiedDiff, reverted: true })).toBe('reverted');
    expect(getDiffFileStatus({ ...modifiedDiff, after: '' })).toBe('deleted');
    expect(
      getDiffFileStatus({ ...modifiedDiff, existed_before: true, before: '', after: '', current: '' }),
    ).toBe('modified');

    // Actual Rust similar::TextDiff output ends with a trailing newline & may include git headers
    const trailingNewlineDiff: RunFileDiffItem = {
      ...modifiedDiff,
      unified_diff:
        'diff --git a/src/main.ts b/src/main.ts\nindex 111..222 100644\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n',
    };
    const parsedRustDiff = parseUnifiedDiffHunks(trailingNewlineDiff);
    expect(parsedRustDiff).toHaveLength(1);
    expect(parsedRustDiff[0].lines).toEqual([
      { kind: 'del', oldNum: 1, newNum: null, text: 'const a = 1;' },
      { kind: 'add', oldNum: null, newNum: 1, text: 'const a = 2;' },
    ]);
  });

  it('merges DB filmstrip frames and live SSE action_frame coordinates without duplicates', () => {
    const events: RunEvent[] = [
      {
        run_id: 'r1',
        seq: 1,
        timestamp: '2026-11-30T10:00:01Z',
        kind: 'action_frame',
        agent_id: 'Gemini',
        tool_call_id: null,
        summary: 'computer_use:click',
        artifact_id: 'art_1',
        payload: { artifact_id: 'art_1', x: 320, y: 180, url: 'http://127.0.0.1:5173' },
      },
      {
        run_id: 'r1',
        seq: 2,
        timestamp: '2026-11-30T10:00:02Z',
        kind: 'action_frame',
        agent_id: 'Gemini',
        tool_call_id: null,
        summary: 'verify_ui:screenshot',
        artifact_id: 'art_2',
        payload: { artifact_id: 'art_2', label: 'verify_ui:screenshot', url: 'http://127.0.0.1:5173/dash' },
      },
    ];
    const merged = mergeFilmstripFrames(
      [
        {
          artifact_id: 'art_1',
          label: 'computer_use:click',
          mime_type: 'image/png',
          size_bytes: 1024,
          timestamp: '2026-11-30T10:00:01Z',
          raw_url: '/api/artifacts/art_1/raw',
        },
      ],
      events,
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ index: 1, artifact_id: 'art_1', x: 320, y: 180 });
    expect(merged[1]).toMatchObject({ index: 2, artifact_id: 'art_2', label: 'verify_ui:screenshot' });
  });

  it('flags mutating or multi-statement SQL while permitting read-only queries and masking sensitive DB columns', () => {
    expect(isSqlPotentiallyMutating('SELECT * FROM users LIMIT 10;')).toBe(false);
    expect(isSqlPotentiallyMutating('/* note */ SELECT id FROM orders')).toBe(false);
    expect(isSqlPotentiallyMutating("SELECT 'DELETE FROM users' AS txt")).toBe(false);
    expect(isSqlPotentiallyMutating('PRAGMA table_info(users)')).toBe(false);

    expect(isSqlPotentiallyMutating('DELETE FROM users WHERE id = 1')).toBe(true);
    expect(isSqlPotentiallyMutating('SELECT 1; DROP TABLE users;')).toBe(true);
    expect(isSqlPotentiallyMutating('EXPLAIN ANALYZE DELETE FROM users')).toBe(true);
    expect(isSqlPotentiallyMutating('WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d')).toBe(true);

    expect(isSensitiveColumnName('password_hash')).toBe(true);
    expect(isSensitiveColumnName('api_key')).toBe(true);
    expect(isSensitiveColumnName('username')).toBe(false);
    expect(maskSensitiveCellValue('password_hash', 'supersecret99')).toBe('su••••99');
    expect(maskSensitiveCellValue('notes', 'sk_live_TEST1234567890')).toBe('***REDACTED***');
    expect(maskSensitiveCellValue('email', 'alice@example.com')).toBe('alice@example.com');
  });

  it('renders all 4 modular UI components cleanly without native <select> tags and with required test IDs', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });

    const dockHtml = renderToStaticMarkup(
      React.createElement(BrowserDockBar, {
        client,
        workspaceRoot: 'C:/repo',
        activeRunId: 'run_1',
        pendingHandover: {
          run_id: 'run_1',
          reason: '2fa',
          url: 'https://app.example.com/2fa',
          message: 'Enter OTP in visible browser.',
        },
      }),
    );
    expect(dockHtml).toContain('data-testid="browser-dock-bar"');
    expect(dockHtml).toContain('data-testid="browser-handover-card"');
    expect(dockHtml).toContain('data-testid="browser-handover-resume-btn"');
    expect(dockHtml).toContain('Resume Bot');
    expect(dockHtml).not.toMatch(/<select[\s>]/i);

    const diffHtml = renderToStaticMarkup(
      React.createElement(VisualDiffPanel, {
        client,
        runId: 'run_1',
        initialDiffs: [
          {
            run_id: 'run_1',
            workspace_root: 'C:/repo',
            path: 'src/App.tsx',
            existed_before: true,
            before: 'const x = 1;\n',
            after: 'const x = 2;\n',
            current: 'const x = 3;\n',
            unified_diff: '--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1,1 +1,1 @@\n-const x = 1;\n+const x = 2;\n',
            added_lines: 1,
            removed_lines: 1,
            reverted: false,
            tool_call_ids: ['tc_1'],
            updated_at: '2026-11-30T10:00:00Z',
          },
        ],
      }),
    );
    expect(diffHtml).toContain('data-testid="visual-diff-panel"');
    expect(diffHtml).toContain('data-testid="undo-last-run-btn"');
    expect(diffHtml).toContain('data-testid="revert-file-btn"');
    expect(diffHtml).toContain('Edited locally');
    expect(diffHtml).not.toMatch(/<select[\s>]/i);

    const filmHtml = renderToStaticMarkup(
      React.createElement(ActionFilmstripDrawer, {
        client,
        runId: 'run_1',
        open: true,
        onClose: () => {},
        liveEvents: [
          {
            run_id: 'run_1',
            seq: 1,
            timestamp: '2026-11-30T10:00:00Z',
            kind: 'action_frame',
            agent_id: 'Gemini',
            tool_call_id: null,
            summary: 'click:#save',
            artifact_id: 'art_99',
            payload: { artifact_id: 'art_99', x: 100, y: 200 },
          },
        ],
      }),
    );
    expect(filmHtml).toContain('data-testid="action-filmstrip-drawer"');
    expect(filmHtml).toContain('data-testid="filmstrip-frame-1"');
    expect(filmHtml).toContain('/api/artifacts/art_99/raw?token=tok');
    expect(filmHtml).not.toMatch(/<select[\s>]/i);

    const tabs: WorkbenchTabId[] = ['ports', 'ci', 'api', 'db', 'vault', 'rules_docs'];
    for (const tab of tabs) {
      const wbHtml = renderToStaticMarkup(
        React.createElement(WorkbenchToolsDrawer, {
          client,
          workspaceRoot: 'C:/repo',
          open: true,
          activeTab: tab,
          onClose: () => {},
          onSendPrompt: () => {},
        }),
      );
      expect(wbHtml).toContain('data-testid="workbench-tools-drawer"');
      expect(wbHtml).toContain(`data-testid="workbench-tab-${tab}"`);
      expect(wbHtml).not.toMatch(/<select[\s>]/i);
    }
  });
});

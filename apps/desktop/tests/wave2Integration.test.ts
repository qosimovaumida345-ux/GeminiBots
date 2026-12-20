import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildMentionPaletteItems,
  clampSplitDimension,
  computeReplayCutoffSeq,
  isOfficeOrArchiveFile,
  parseComposerSlashModes,
} from '../src/App';
import {
  buildCustomHttpRequestPayload,
  ExtensionsView,
  FREE_API_TESTER_METHODS,
} from '../src/components/SecondaryViews';
import { WorkspaceCodePanel } from '../src/components/WorkspaceCodePanel';
import { RuntimeApiClient } from '../src/lib/runtime';

function makeMockClient(): RuntimeApiClient {
  const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'test-token' });
  client.req = (async () => ({})) as RuntimeApiClient['req'];
  client.getWorkspaceRules = async () => ({
    exists: true,
    path: '.geminibots/rules.md',
    primary_path: '.geminibots/rules.md',
    content: '# Project Rules\n- Zero select elements',
  });
  client.getRunDiffs = async () => ({ run_id: 'run_1', diffs: [] });
  client.getConversationDiffs = async () => ({ conversation_id: 'conv_1', diffs: [] });
  client.getPreviewStatus = async () => ({ active: false, logs: [] });
  return client;
}

describe('Wave 2 composer slash & mention integration helpers', () => {
  const baseDefaults = {
    executionMode: 'execute' as const,
    permissionProfile: 'ask_every_time' as const,
    goalMode: false,
    boostMode: false,
    teamworkMode: false,
    swarmMode: false,
    councilMode: false,
    nightshiftMode: false,
    browserMode: false,
    computerMode: false,
    autoVerify: false,
  };

  it('parses multiple whitespace-separated slash tokens simultaneously', () => {
    const parsed = parseComposerSlashModes(
      '/browser /boost /verify /goal inspect http://127.0.0.1:3000/app and run /usr/bin/test',
      baseDefaults,
    );
    expect(parsed.browserMode).toBe(true);
    expect(parsed.boostMode).toBe(true);
    expect(parsed.autoVerify).toBe(true);
    expect(parsed.goalMode).toBe(true);
    expect(parsed.executionMode).toBe('execute');
    expect(parsed.matchedTokens).toEqual(['/browser', '/boost', '/verify', '/goal']);
    expect(parsed.cleanedPrompt).toBe('inspect http://127.0.0.1:3000/app and run /usr/bin/test');
  });

  it('enforces plan_only when /plan is present even with other flags', () => {
    const parsed = parseComposerSlashModes('/plan /verify outline architecture', {
      ...baseDefaults,
      goalMode: true,
    });
    expect(parsed.executionMode).toBe('plan_only');
    expect(parsed.goalMode).toBe(false);
    expect(parsed.autoVerify).toBe(true);
    expect(parsed.cleanedPrompt).toBe('outline architecture');
  });

  it('keeps Studio bots & active @skills FIRST in bare @ top-20 ahead of @errors/@git/@port/@file', () => {
    const bots = Array.from({ length: 12 }, (_, i) => ({
      id: `bot_${i}`,
      name: i === 0 ? 'Gemini' : `Specialist_${i}`,
      role: 'engineer',
    }));
    const installedSkills = Array.from({ length: 10 }, (_, i) => ({
      name: `skill_${i}`,
      description: `Skill ${i}`,
      source_scope: 'workspace',
    }));

    const { token, items } = buildMentionPaletteItems({
      draft: 'Check with @',
      bots,
      installedSkills,
      workspaceTree: {
        name: 'repo',
        relative_path: '',
        kind: 'dir',
        children: [{ name: 'App.tsx', relative_path: 'src/App.tsx', kind: 'file' }],
      },
    });

    expect(token).toBe('@');
    expect(items.length).toBeLessThanOrEqual(20);
    expect(items[0].label).toBe('@Gemini');
    expect(items[0].kind).toBe('bot');

    const lastSkillOrBotIdx = items.reduce(
      (maxIdx, item, idx) =>
        item.kind === 'bot' || item.kind === 'skill' ? Math.max(maxIdx, idx) : maxIdx,
      -1,
    );
    const firstContextIdx = items.findIndex((item) => item.kind === 'context');
    expect(firstContextIdx).toBeGreaterThan(lastSkillOrBotIdx);
    expect(items.map((i) => i.label)).toEqual(
      expect.arrayContaining(['@errors', '@git', '@port', '@file']),
    );
  });

  it('supports @file path autocomplete against workspace tree', () => {
    const { token, items } = buildMentionPaletteItems({
      draft: 'Inspect @file compo',
      bots: [{ id: 'b1', name: 'Gemini', role: 'coordinator' }],
      installedSkills: [],
      workspaceTree: {
        name: 'root',
        relative_path: '',
        kind: 'dir',
        children: [
          {
            name: 'src',
            relative_path: 'src',
            kind: 'dir',
            children: [
              { name: 'App.tsx', relative_path: 'src/App.tsx', kind: 'file' },
              {
                name: 'components',
                relative_path: 'src/components',
                kind: 'dir',
                children: [
                  {
                    name: 'WorkspaceCodePanel.tsx',
                    relative_path: 'src/components/WorkspaceCodePanel.tsx',
                    kind: 'file',
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(token).toBe('@file compo');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'file',
      label: '@file src/components/WorkspaceCodePanel.tsx',
    });
  });

  it('detects office/PDF/archive binary files for backend extractDocumentFile routing', () => {
    expect(isOfficeOrArchiveFile({ name: 'report.xlsx', type: '' })).toBe(true);
    expect(isOfficeOrArchiveFile({ name: 'legacy.XLS', type: '' })).toBe(true);
    expect(isOfficeOrArchiveFile({ name: 'spec.pdf', type: 'application/pdf' })).toBe(true);
    expect(isOfficeOrArchiveFile({ name: 'brief.docx', type: '' })).toBe(true);
    expect(isOfficeOrArchiveFile({ name: 'bundle.zip', type: 'application/zip' })).toBe(true);
    expect(isOfficeOrArchiveFile({ name: 'data.ods', type: '' })).toBe(true);
    expect(isOfficeOrArchiveFile({ name: 'App.tsx', type: 'text/plain' })).toBe(false);
    expect(isOfficeOrArchiveFile({ name: 'photo.png', type: 'image/png' })).toBe(false);
  });

  it('fixes replay cutoff seq calculation without dropping live post-reattach tokens', () => {
    const matching = computeReplayCutoffSeq({
      lastLoadedMsg: { id: 'm2', role: 'assistant', content: 'Hello wor' },
      runObj: { partial_response: 'Hello wor', last_seq: 14 },
      knownSeq: 9,
    });
    expect(matching).toEqual({ reuseTrailingAssistant: true, replayCutoffSeq: 14 });

    // Empty partial_response with a prior completed assistant bubble must start a fresh streaming turn
    const priorTurn = computeReplayCutoffSeq({
      lastLoadedMsg: { id: 'm1', role: 'assistant', content: 'Old answer' },
      runObj: { partial_response: '', last_seq: 2 },
    });
    expect(priorTurn).toEqual({ reuseTrailingAssistant: false, replayCutoffSeq: 0 });
  });

  it('clamps split pane dimensions safely inside container budgets', () => {
    expect(clampSplitDimension(200, 1280, 320, 340)).toBe(320);
    expect(clampSplitDimension(1200, 1280, 320, 340)).toBe(940);
    expect(clampSplitDimension(520, 1280, 320, 340)).toBe(520);
    expect(clampSplitDimension(500, 0, 320, 340)).toBe(500);
  });
});

describe('Wave 2 WorkspaceCodePanel, SecondaryViews API tester & DOM invariants', () => {
  it('WorkspaceCodePanel renders Tools tab, Rules shortcut, VisualDiffPanel, and zero <select>', () => {
    const client = makeMockClient();
    const baseProps = {
      client,
      workspaceRoot: '/repo',
      tree: { name: 'repo', path: '', kind: 'dir' as const, children: [] },
      activeFilePath: null,
      changedFiles: {},
      highlightRange: null,
      selectedModelId: 'gemini-4-ultra',
      selectedProviderId: 'gemini_studio',
      conversationId: 'conv_1',
      activeRunId: null,
      latestRunId: 'run_1',
      onSelectFile: () => {},
      onRefreshTree: async () => {},
      onSendSnippetToChat: () => {},
      onPickWorkspace: () => {},
      onClose: () => {},
    };

    const codeHtml = renderToStaticMarkup(React.createElement(WorkspaceCodePanel, baseProps));
    expect(codeHtml).toContain('data-testid="workspace-code-panel"');
    expect(codeHtml).toContain('data-testid="code-tab-tools"');
    expect(codeHtml).toContain('data-testid="code-rules-shortcut-btn"');
    expect(codeHtml.toLowerCase()).not.toContain('<select');

    const diffHtml = renderToStaticMarkup(
      React.createElement(WorkspaceCodePanel, { ...baseProps, requestedTab: 'diff', tabNonce: 1 }),
    );
    expect(diffHtml).toContain('data-testid="visual-diff-panel"');
    expect(diffHtml).not.toContain('class="diff-view"');

    const toolsHtml = renderToStaticMarkup(
      React.createElement(WorkspaceCodePanel, {
        ...baseProps,
        requestedTab: 'tools',
        requestedToolsTab: 'ports',
        tabNonce: 2,
      }),
    );
    expect(toolsHtml).toContain('data-testid="workbench-tools-drawer"');
    expect(toolsHtml.toLowerCase()).not.toContain('<select');
  });

  it('ExtensionsView free_apis tester renders HTTP method pills without <select> and validates payloads', () => {
    expect(FREE_API_TESTER_METHODS).toEqual(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);

    const postResult = buildCustomHttpRequestPayload({
      workspaceRoot: '/repo',
      method: 'post',
      url: 'https://httpbin.org/post',
      headersJson: '{"Content-Type":"application/json"}',
      bodyText: '{"hello":"world"}',
      confirmed: true,
    });
    expect(postResult).toEqual({
      ok: true,
      payload: {
        workspace_root: '/repo',
        method: 'POST',
        url: 'https://httpbin.org/post',
        headers: { 'Content-Type': 'application/json' },
        json_body: { hello: 'world' },
        body_text: undefined,
        confirmed: true,
      },
    });

    const getResult = buildCustomHttpRequestPayload({
      workspaceRoot: null,
      method: 'GET',
      url: 'https://api.github.com/zen',
      headersJson: '',
      bodyText: '{"ignored":true}',
    });
    expect(getResult.ok).toBe(true);
    if (getResult.ok) {
      expect(getResult.payload.json_body).toBeUndefined();
      expect(getResult.payload.body_text).toBeUndefined();
    }

    const badHeaders = buildCustomHttpRequestPayload({
      workspaceRoot: '/repo',
      method: 'POST',
      url: 'https://httpbin.org/post',
      headersJson: '{bad json',
      bodyText: '',
    });
    expect(badHeaders.ok).toBe(false);
    if (!badHeaders.ok) {
      expect(badHeaders.error).toMatch(/valid JSON/i);
    }

    const html = renderToStaticMarkup(
      React.createElement(ExtensionsView, {
        client: makeMockClient(),
        workspaceRoot: '/repo',
        initialTab: 'free_apis',
      }),
    );
    expect(html).toContain('data-testid="free-api-tester-card"');
    expect(html).toContain('data-testid="free-api-url-input"');
    expect(html).toContain('data-testid="free-api-send-btn"');
    for (const m of FREE_API_TESTER_METHODS) {
      expect(html).toContain(`data-testid="free-api-method-${m}"`);
    }
    expect(html.toLowerCase()).not.toContain('<select');
  });

  it('preserves desktop UI invariants (zero <select>, zero inline script, zero forbidden E2E regressors)', () => {
    const desktopRoot = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(desktopRoot, 'index.html'), 'utf8');
    expect(html.toLowerCase()).not.toContain('<script>');

    const appSource = fs.readFileSync(path.join(desktopRoot, 'src/App.tsx'), 'utf8');
    expect(appSource).not.toContain('bot-desktop-panel');
    expect(appSource).not.toContain('rewind-msg-');
    expect(appSource).not.toContain('fork-msg-');
    expect(appSource).not.toContain('msg-turn-actions');

    const codePanelSource = fs.readFileSync(
      path.join(desktopRoot, 'src/components/WorkspaceCodePanel.tsx'),
      'utf8',
    );
    expect(codePanelSource).toContain('preview-ask-bot-btn');
    expect(codePanelSource).toContain('preview-feedback-input');
    expect(codePanelSource).toContain('preview-feedback-submit');
    expect(codePanelSource).toContain('VisualDiffPanel');
    expect(codePanelSource).toContain('WorkbenchToolsDrawer');

    const srcDir = path.join(desktopRoot, 'src');
    const stack = [srcDir];
    const tsxFiles: string[] = [];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(tsx|jsx|html)$/i.test(entry.name)) tsxFiles.push(full);
      }
    }
    tsxFiles.push(path.join(desktopRoot, 'index.html'));
    for (const file of tsxFiles) {
      const raw = fs.readFileSync(file, 'utf8');
      // Strip JSX block comments {/* ... */} and line comments so explanatory "(no native <select>)" comments don't trigger false positives
      const stripped = raw
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(stripped.toLowerCase(), `Unexpected <select> in ${file}`).not.toMatch(/<select[\s>]/);
    }
  });

  it('verifies Wave 2 reviewer fixes: queue CSS classes, /verify default, /computer activation, background SSE finalization & diff fallback', () => {
    const desktopRoot = path.resolve(__dirname, '..');
    const cssSource = fs.readFileSync(path.join(desktopRoot, 'src/styles/studio.css'), 'utf8');
    expect(cssSource).toContain('.chat-queue-chip');
    expect(cssSource).toContain('.chat-queue-pos');
    expect(cssSource).toContain('.chat-queue-text');
    expect(cssSource).toMatch(/\.mention-context-chip[\s\S]*overflow-wrap:\s*anywhere/);
    expect(cssSource).toMatch(/\.mention-context-chip[\s\S]*max-width:\s*100%/);

    const appSource = fs.readFileSync(path.join(desktopRoot, 'src/App.tsx'), 'utf8');
    // autoVerify starts false so regular chats don't enable auto_verify unless /verify or dock toggle is used
    expect(appSource).toMatch(/useState<boolean>\(false\);[\s\S]*filmstripOpen/);
    expect(appSource).toContain('data-testid="verify-mode-active-chip"');
    // Both legacy shortcuts now share the same visible DeepDive session.
    expect(appSource).toContain('(?:computer|browser)');
    expect(appSource).toContain('await handleOpenSkydiveApp(prompt)');
    expect(appSource).not.toContain('setComputerMode(true)');
    expect(appSource).not.toContain('setBrowserMode(true)');
    // Background poller & approval cleanup invoke handleTerminalRunOutcome instead of skipping cleanup on open SSE
    expect(appSource).not.toContain('if (!sseUnsubsByConvRef.current.has(convId))');
    // WorkspaceCodePanel passes lastEditRunId rather than lastEditRunId || lastRunId
    expect(appSource).toContain('latestRunId={lastEditRunId}');
    expect(appSource).toContain('aria-orientation=');
    expect(appSource).toContain('aria-valuenow=');

    const codePanelSource = fs.readFileSync(
      path.join(desktopRoot, 'src/components/WorkspaceCodePanel.tsx'),
      'utf8',
    );
    expect(codePanelSource).toContain('activeRunId === latestRunId');

    // Follow-up read-only run without edits should still render VisualDiffPanel scoped to conversation diffs
    const qaFollowupHtml = renderToStaticMarkup(
      React.createElement(WorkspaceCodePanel, {
        client: makeMockClient(),
        workspaceRoot: '/repo',
        tree: { name: 'repo', path: '', kind: 'dir' as const, children: [] },
        activeFilePath: null,
        changedFiles: {},
        highlightRange: null,
        selectedModelId: 'gemini-4-ultra',
        selectedProviderId: 'gemini_studio',
        conversationId: 'conv_1',
        activeRunId: 'run_qa_only',
        latestRunId: null,
        requestedTab: 'diff',
        tabNonce: 3,
        onSelectFile: () => {},
        onRefreshTree: async () => {},
        onSendSnippetToChat: () => {},
        onPickWorkspace: () => {},
        onClose: () => {},
      }),
    );
    expect(qaFollowupHtml).toContain('data-testid="visual-diff-panel"');
  });

  it('renders Paste JSON button on MCP tab and exposes importMcpJson & reconnectMcpServer client helpers', async () => {
    const mockClient = makeMockClient();
    const calls: { url: string; method?: string; body?: string }[] = [];
    mockClient.req = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
      return { ok: true, imported: [{ id: 'mcp_1', name: 'Roblox_Studio', transport: 'stdio', connected: true, tools_count: 41, status: 'Connected (41 tools)' }] };
    }) as RuntimeApiClient['req'];

    const mcpHtml = renderToStaticMarkup(
      React.createElement(ExtensionsView, {
        client: mockClient,
        workspaceRoot: null,
        initialTab: 'mcp',
      }),
    );
    expect(mcpHtml).toContain('data-testid="mcp-paste-json-btn"');
    expect(mcpHtml).toContain('Paste JSON');

    const res = await mockClient.importMcpJson('{"mcpServers":{"Roblox_Studio":{"command":"cmd.exe","args":["/c","echo ok"]}}}');
    expect(res.ok).toBe(true);
    expect(res.imported[0].tools_count).toBe(41);
    expect(calls[0].url).toBe('/api/mcp/import-json');
    expect(calls[0].method).toBe('POST');

    await mockClient.reconnectMcpServer('mcp_1');
    expect(calls[1].url).toBe('/api/mcp/servers/mcp_1/reconnect');
    expect(calls[1].method).toBe('POST');
  });
});

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupAllTempWorkspaces,
  createConflictingGitRepo,
  createMinimalWavBase64,
  createSeededSqliteDb,
  createTempWorkspace,
  initTempGitRepo,
  openSqliteDb,
  parsePngDimensions,
  seedEnvAndPackages,
  seedSlashPrompts,
} from '../helpers/fixtures.ts';
import { startIsolatedStack, type IsolatedStack } from '../helpers/harness.ts';
import { startBrowserErrorTarget } from '../helpers/mock-browser-target.ts';
import { startMockConnectorServer } from '../helpers/mock-connector.ts';
import { startMockLlmServer } from '../helpers/mock-llm.ts';
import { startAuthMcpServer } from '../helpers/mock-mcp.ts';
import { getFreePort } from '../helpers/ports.ts';
import { emitTauriEvent, getSpokenLog, getTauriInvokeLog } from '../helpers/tauri-mock.ts';

function buildMinimalPng(width: number, height: number): Buffer {
  // Valid 8-byte PNG signature + 25-byte IHDR chunk + empty IDAT/IEND markers for header dimension parsing
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.writeUInt8(8, 16); // bit depth
  ihdr.writeUInt8(6, 17); // RGBA
  ihdr.writeUInt8(0, 18); // compression
  ihdr.writeUInt8(0, 19); // filter
  ihdr.writeUInt8(0, 20); // interlace
  ihdr.writeUInt32BE(0, 21);
  return Buffer.concat([sig, ihdr]);
}

async function isPortOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(500);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
    sock.connect(port, host);
  });
}

describe('E2E Infrastructure Smoke Suite', () => {
  const activeStacks: IsolatedStack[] = [];

  afterEach(async () => {
    while (activeStacks.length > 0) {
      const s = activeStacks.pop();
      if (s) await s.stop();
    }
    cleanupAllTempWorkspaces();
  });

  it('allocates free ephemeral TCP ports on 127.0.0.1', async () => {
    const p1 = await getFreePort();
    const p2 = await getFreePort();
    expect(p1).toBeGreaterThan(1024);
    expect(p2).toBeGreaterThan(1024);
    expect(p1).not.toBe(p2);
  });

  it('exercises mock-llm SSE streaming, reasoning_content, tool_calls, and seenRequests capture', async () => {
    const mockLlm = await startMockLlmServer();
    try {
      const modelsResp = await fetch(`${mockLlm.baseUrl}/models`);
      expect(modelsResp.ok).toBe(true);
      const modelsJson = (await modelsResp.json()) as { data: Array<{ id: string }> };
      expect(modelsJson.data.map((m) => m.id)).toContain('mock-coder');

      mockLlm.enqueue({
        delayMs: 25,
        reasoningContent: 'Inspecting workspace files first.',
        toolCalls: [
          {
            id: 'call_tool_1',
            name: 'workspace_diagnostics',
            arguments: { path: 'src/index.ts' },
          },
        ],
        usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
      });
      mockLlm.enqueue({
        contentChunks: ['Final ', 'synthesis ', 'complete.'],
        usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 },
      });

      const resp0 = await fetch(`${mockLlm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-coder',
          reasoning_effort: 'low',
          stream: true,
          messages: [{ role: 'user', content: 'Run diagnostics on @browser' }],
        }),
      });
      expect(resp0.ok).toBe(true);
      const sse0 = await resp0.text();
      expect(sse0).toContain('"reasoning_content":"Inspecting workspace files first."');
      expect(sse0).toContain('"name":"workspace_diagnostics"');
      expect(sse0).toContain('"finish_reason":"tool_calls"');
      expect(sse0).toContain('data: [DONE]');

      const resp1 = await fetch(`${mockLlm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-thorough',
          reasoning_effort: 'medium',
          stream: false,
          messages: [{ role: 'user', content: 'Summarize result' }],
        }),
      });
      expect(resp1.ok).toBe(true);
      const json1 = (await resp1.json()) as any;
      expect(json1.choices[0].message.content).toBe('Final synthesis complete.');
      expect(json1.usage.total_tokens).toBe(92);

      expect(mockLlm.seenRequests).toHaveLength(2);
      expect(mockLlm.seenRequests[0].reasoningEffort).toBe('low');
      expect(mockLlm.seenRequests[0].promptText).toContain('@browser');
      expect(mockLlm.seenRequests[1].model).toBe('mock-thorough');
      expect(mockLlm.seenRequests[1].reasoningEffort).toBe('medium');
    } finally {
      await mockLlm.close();
    }
  });

  it('exercises mock-mcp Bearer auth enforcement (401 without/wrong token -> 200 initialize/tools/list/tools/call)', async () => {
    const mcp = await startAuthMcpServer({ expectedToken: 'secret-mcp-token-xyz' });
    try {
      const noAuth = await fetch(mcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      expect(noAuth.status).toBe(401);

      const wrongAuth = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      expect(wrongAuth.status).toBe(401);
      expect(mcp.getUnauthorizedCount()).toBe(2);

      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcp.expectedToken}`,
      };
      const initRes = await fetch(mcp.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      expect(initRes.status).toBe(200);
      const sid = initRes.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();

      const listRes = await fetch(mcp.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid! },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      expect(listRes.status).toBe(200);
      const listSse = await listRes.text();
      expect(listSse).toContain('"name":"auth_echo"');

      const callRes = await fetch(mcp.url, {
        method: 'POST',
        headers: { ...authHeaders, 'mcp-session-id': sid! },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'auth_echo', arguments: { message: 'hello-auth' } },
        }),
      });
      expect(callRes.status).toBe(200);
      const callJson = (await callRes.json()) as any;
      expect(callJson.result.content[0].text).toBe('AUTH_MCP_OK:auth_echo:hello-auth');
      expect(mcp.seenToolCalls).toHaveLength(1);
    } finally {
      await mcp.close();
    }
  });

  it('exercises mock-connector and mock-browser-target servers', async () => {
    const conn = await startMockConnectorServer({ defaultToken: 'pat-e2e-123' });
    const target = await startBrowserErrorTarget();
    try {
      const badGh = await fetch(`${conn.url}/user`, {
        headers: { Authorization: 'Bearer bad' },
      });
      expect(badGh.status).toBe(401);

      const okGh = await fetch(`${conn.url}/user`, {
        headers: { Authorization: 'Bearer pat-e2e-123' },
      });
      expect(okGh.status).toBe(200);
      expect(((await okGh.json()) as any).login).toBe('e2e-octocat');

      const okLinear = await fetch(`${conn.url}/graphql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'pat-e2e-123' },
        body: JSON.stringify({ query: 'query { viewer { id } }' }),
      });
      expect(okLinear.status).toBe(200);
      expect(((await okLinear.json()) as any).data.viewer.email).toBe('linear@e2e.local');

      const okCf = await fetch(`${conn.url}/user/tokens/verify`, {
        headers: { Authorization: 'Bearer pat-e2e-123' },
      });
      expect(okCf.status).toBe(200);
      expect(((await okCf.json()) as any).success).toBe(true);

      const errHtml = await (await fetch(target.url)).text();
      expect(errHtml).toContain('E2E_BROWSER_CONSOLE_ERROR');
      expect(errHtml).toContain(target.corsBlockedUrl);

      const fail500 = await fetch(target.fail500Url);
      expect(fail500.status).toBe(500);

      const corsResp = await fetch(target.corsBlockedUrl);
      expect(corsResp.status).toBe(200);
      expect(corsResp.headers.get('access-control-allow-origin')).toBeNull();

      const okPage = await fetch(target.okUrl);
      expect(okPage.status).toBe(200);
    } finally {
      await conn.close();
      await target.close();
    }
  });

  it('exercises fixtures.ts (git conflicts, slash prompts, env/packages, SQLite DB, PNG IHDR, WAV)', async () => {
    const gitRepo = initTempGitRepo({ 'README.md': '# Hello\n' });
    expect(gitRepo.headSha).toMatch(/^[0-9a-f]{40}$/);

    const conflict = createConflictingGitRepo(
      'src/auth.ts',
      'export const mode = "base";\n',
      'export const mode = "current";\n',
      'export const mode = "incoming";\n',
    );
    const conflictText = fs.readFileSync(conflict.conflictFilePath, 'utf8');
    expect(conflictText).toContain('<<<<<<<');
    expect(conflictText).toContain('=======');
    expect(conflictText).toContain('>>>>>>>');

    const ws = createTempWorkspace();
    const promptPaths = seedSlashPrompts(ws.dir, [
      {
        slug: 'review',
        name: 'Code Review',
        description: 'Review modified files',
        argumentHint: '<file>',
        body: 'Review $ARGUMENTS carefully.',
      },
    ]);
    expect(fs.readFileSync(promptPaths[0], 'utf8')).toContain('Review $ARGUMENTS carefully.');

    seedEnvAndPackages(ws.dir, {
      env: { API_KEY: 'local-only-test-key' },
      envExample: ['API_KEY', 'MISSING_SECRET'],
      sourceFiles: { 'src/index.ts': 'export const k = process.env.MISSING_SECRET;\n' },
      packageJson: { name: 'fixture-app', version: '1.0.0', dependencies: {} },
      cargoToml: '[package]\nname = "fixture"\nversion = "0.1.0"\n',
      pyprojectToml: '[project]\nname = "fixture"\nversion = "0.1.0"\n',
    });
    expect(fs.existsSync(path.join(ws.dir, '.env.example'))).toBe(true);
    expect(fs.existsSync(path.join(ws.dir, 'Cargo.toml'))).toBe(true);

    const dbPath = createSeededSqliteDb(path.join(ws.dir, 'data', 'test.sqlite'), [
      'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      "INSERT INTO items (name) VALUES ('alpha'), ('beta');",
    ]);
    const db = openSqliteDb(dbPath);
    try {
      const row = db.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number };
      expect(row.cnt).toBe(2);
    } finally {
      db.close();
    }

    const pngBuf = buildMinimalPng(120, 80);
    const dims = parsePngDimensions(`data:image/png;base64,${pngBuf.toString('base64')}`);
    expect(dims.width).toBe(120);
    expect(dims.height).toBe(80);

    const wavB64 = createMinimalWavBase64(250);
    const wavBuf = Buffer.from(wavB64, 'base64');
    expect(wavBuf.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wavBuf.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wavBuf.length).toBeGreaterThan(44);
  });

  it('boots isolated runtime + warmed Vite + Playwright with Tauri/Audio mock, zero browser errors/selects, and clean teardown', async () => {
    const mockLlm = await startMockLlmServer();
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const runtimePort = stack.runtimePort;
    const vitePort = stack.vitePort!;

    try {
      // Verify real runtime responds & accepts Mock LLM registration
      const botsRes = await stack.api('/api/bots');
      expect(botsRes.ok).toBe(true);
      expect(botsRes.json.bots.length).toBeGreaterThanOrEqual(1);

      const regRes = await stack.registerMockLlm(mockLlm.url);
      expect(regRes.ok).toBe(true);
      expect(regRes.json.provider?.id).toBe('mock_oai');

      // Open real Desktop UI with Tauri + Audio mock installed
      const managed = await stack.openPage({ tauriMock: true });
      try {
        managed.assertNoBrowserErrors();
        await managed.assertNoNativeSelect();

        // Verify Tauri IPC get_runtime_connection was invoked by detectRuntimeConnection() (async bootStudio)
        await managed.page.waitForFunction(
          () =>
            Array.isArray((window as any).__e2eTauriInvokes) &&
            (window as any).__e2eTauriInvokes.some((i: any) => i.cmd === 'get_runtime_connection'),
          null,
          { timeout: 15000 },
        );
        const invokes = await getTauriInvokeLog(managed.page);
        expect(invokes.some((i) => i.cmd === 'get_runtime_connection')).toBe(true);

        // Verify __e2eEmitTauriEvent delivers events to @tauri-apps/api/event listeners
        await managed.page.evaluate(async () => {
          const w = window as any;
          w.__e2eReceivedHandsfree = [];
          const handlerId = w.__TAURI_INTERNALS__.transformCallback((ev: any) => {
            w.__e2eReceivedHandsfree.push(ev.payload);
          });
          await w.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
            event: 'pet-handsfree-trigger',
            target: { kind: 'Any' },
            handler: handlerId,
          });
        });
        await emitTauriEvent(managed.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });
        const received = await managed.page.evaluate(() => (window as any).__e2eReceivedHandsfree);
        expect(received).toEqual([{ hotkey: 'Ctrl+Shift+Space' }]);

        // Verify deterministic WebAudio capture + speechSynthesis spy
        const audioTest = await managed.page.evaluate(async () => {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const ctx = new AudioContext();
          const src = ctx.createMediaStreamSource(stream);
          const proc = ctx.createScriptProcessor(1024, 1, 1);
          let peak = 0;
          await new Promise<void>((resolve) => {
            proc.onaudioprocess = (ev: any) => {
              const ch = ev.inputBuffer.getChannelData(0) as Float32Array;
              for (let i = 0; i < ch.length; i++) {
                peak = Math.max(peak, Math.abs(ch[i]));
              }
              resolve();
            };
            src.connect(proc);
            proc.connect(ctx.destination);
          });
          proc.disconnect();
          stream.getTracks().forEach((t) => t.stop());
          await ctx.close();

          const utter = new SpeechSynthesisUtterance('Task complete.');
          window.speechSynthesis.speak(utter);
          return peak;
        });
        expect(audioTest).toBeGreaterThan(0.05);

        const spoken = await getSpokenLog(managed.page);
        expect(spoken.some((s) => s.type === 'speechSynthesis' && s.text === 'Task complete.')).toBe(true);

        // Also visit ?window=pet with Tauri mock and verify zero errors / zero <select>
        const petPage = await stack.openPage({
          urlPath: '/?window=pet',
          viewport: { width: 420, height: 420 },
          tauriMock: true,
        });
        try {
          petPage.assertNoBrowserErrors();
          await petPage.assertNoNativeSelect();
        } finally {
          await petPage.close();
        }

        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    } finally {
      await stack.stop();
      const idx = activeStacks.indexOf(stack);
      if (idx >= 0) activeStacks.splice(idx, 1);
      await mockLlm.close();
    }

    // Verify zero leaked listening ports after stack.stop()
    expect(await isPortOpen(runtimePort)).toBe(false);
    expect(await isPortOpen(vitePort)).toBe(false);
  });
});

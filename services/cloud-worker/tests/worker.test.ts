import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createWorkerHandler, runDurableCloudWorkflow } from '../src/index.js';
import { signWorkerRequestWeb, verifyWorkerRequestSignatureWeb } from '../src/crypto.js';
import type { CloudRunDispatchPayload, CloudWorkerEnv, WorkflowStep } from '../src/cfTypes.js';

function createStepRunner(): { step: WorkflowStep; executedSteps: string[] } {
  const executedSteps: string[] = [];
  const step: WorkflowStep = {
    async do<T>(name: string, configOrCb: any, maybeCb?: any): Promise<T> {
      const cb = typeof configOrCb === 'function' ? configOrCb : maybeCb;
      executedSteps.push(name);
      return cb();
    },
    async sleep(name: string) {
      executedSteps.push(`sleep:${name}`);
    },
  };
  return { step, executedSteps };
}

describe('Cloudflare Worker & Durable Workflow Execution', () => {
  it('signs and verifies HMAC requests cleanly across Node crypto and Web Crypto', async () => {
    const secret = 'test-worker-secret-123';
    const path = '/v1/worker/runs/dispatch';
    const body = JSON.stringify({ run_id: 'crun_1' });
    const ts = Math.floor(Date.now() / 1000);

    const webHeaders = await signWorkerRequestWeb(secret, 'POST', path, body, ts);
    const bodyHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
    const canonical = `POST\n${path}\n${ts}\n${bodyHash}`;
    const nodeSig = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');

    expect(webHeaders['x-worker-signature']).toBe(nodeSig);

    const ok = await verifyWorkerRequestSignatureWeb({
      secret,
      method: 'POST',
      pathAndQuery: path,
      rawBody: body,
      timestampHeader: webHeaders['x-worker-timestamp'],
      signatureHeader: webHeaders['x-worker-signature'],
    });
    expect(ok.valid).toBe(true);

    const bad = await verifyWorkerRequestSignatureWeb({
      secret,
      method: 'POST',
      pathAndQuery: path,
      rawBody: JSON.stringify({ run_id: 'tampered' }),
      timestampHeader: webHeaders['x-worker-timestamp'],
      signatureHeader: webHeaders['x-worker-signature'],
    });
    expect(bad.valid).toBe(false);
    expect(bad.reason).toBe('worker_signature_mismatch');
  });

  it('serves /healthz, enforces HMAC on /v1/worker/runs/dispatch, and creates Workflow instance', async () => {
    const handler = createWorkerHandler();
    const created: Array<{ id?: string; params?: any }> = [];
    const env: CloudWorkerEnv = {
      CLOUD_WORKER_SECRET: 'worker-secret-xyz',
      WORKER_VERSION: '1.0.0',
      CLOUD_RUN_WORKFLOW: {
        async create(opts) {
          created.push(opts || {});
          return {
            id: opts?.id || 'wf_1',
            async status() {
              return { status: 'running' };
            },
          };
        },
        async get(id) {
          return {
            id,
            async status() {
              return { status: 'complete' };
            },
          };
        },
      },
    };

    const healthResp = await handler.fetch(new Request('https://worker.example/healthz'), env);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as any;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.runtime).toBe('cloudflare_workflows');
    expect(healthJson.workflow_bound).toBe(true);

    const unauthResp = await handler.fetch(
      new Request('https://worker.example/v1/worker/runs/dispatch', {
        method: 'POST',
        body: JSON.stringify({ run_id: 'crun_1', user_prompt: 'Hi' }),
      }),
      env,
    );
    expect(unauthResp.status).toBe(401);

    const dispatchBody = JSON.stringify({
      run_id: 'crun_wf_1',
      conversation_id: 'cconv_1',
      user_id: 'u1',
      model_id: 'gemini-4-kripton',
      effort: 'low',
      execution_mode: 'execute',
      permission_profile: 'auto_approve',
      user_prompt: 'Fix util.ts',
    });
    const sigHdrs = await signWorkerRequestWeb(
      'worker-secret-xyz',
      'POST',
      '/v1/worker/runs/dispatch',
      dispatchBody,
    );
    const okResp = await handler.fetch(
      new Request('https://worker.example/v1/worker/runs/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...sigHdrs },
        body: dispatchBody,
      }),
      env,
    );
    expect(okResp.status).toBe(202);
    const okJson = (await okResp.json()) as any;
    expect(okJson.workflow_id).toBe('crun_wf_1');
    expect(created).toHaveLength(1);
  });

  it('executes durable multi-step tool loop (edit_workspace_file + remote sandbox + complete)', async () => {
    const callbacks: Array<{ url: string; method: string; body: any }> = [];
    let llmCall = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      callbacks.push({ url, method, body });

      if (url.endsWith('/control')) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'running',
            canceled: false,
            steering_messages: llmCall === 1 ? ['Focus on edge case'] : [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/llm-turn')) {
        llmCall += 1;
        if (llmCall === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              content: '',
              reasoning: 'Editing util.ts first',
              tool_calls: [
                {
                  id: 'tc_1',
                  type: 'function',
                  function: {
                    name: 'edit_workspace_file',
                    arguments: JSON.stringify({
                      path: 'src/util.ts',
                      target: 'return 1;',
                      replacement: 'return 42;',
                      summary: 'Return 42 from answer()',
                    }),
                  },
                },
                {
                  id: 'tc_2',
                  type: 'function',
                  arguments: '{}',
                  function: {
                    name: 'run_cloud_sandbox',
                    arguments: JSON.stringify({ executable: 'node', args: ['--check', 'src/util.ts'] }),
                  },
                },
              ],
              usage: { total_tokens: 150 },
              provider_tier: 'tier3-core',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            content: 'Updated src/util.ts and verified syntax in sandbox. <!-- GOAL_COMPLETE -->',
            reasoning: '',
            tool_calls: [],
            usage: { total_tokens: 80 },
            provider_tier: 'tier3-core',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/sandboxes')) {
        return new Response(JSON.stringify({ id: 'sbx_remote_1' }), { status: 201 });
      }
      if (url.endsWith('/v1/sandboxes/sbx_remote_1/checkout')) {
        return new Response(JSON.stringify({ checked_out_files: ['src/util.ts'] }), { status: 200 });
      }
      if (url.endsWith('/v1/sandboxes/sbx_remote_1/exec')) {
        return new Response(
          JSON.stringify({ exit_code: 0, stdout: 'Syntax OK', stderr: '', timed_out: false }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const { step, executedSteps } = createStepRunner();
    const payload: CloudRunDispatchPayload = {
      run_id: 'crun_dur_1',
      conversation_id: 'cconv_dur_1',
      user_id: 'u1',
      model_id: 'gemini-4-kripton',
      effort: 'low',
      execution_mode: 'execute',
      permission_profile: 'auto_approve',
      user_prompt: 'Fix answer() in src/util.ts',
      goal_mode: true,
      workspace_context: {
        workspace_name: 'repo',
        files: [{ path: 'src/util.ts', content: 'export function answer() { return 1; }' }],
      },
      callback_base_url: 'https://api.example.com',
      sandbox_url: 'https://sandbox.leapcell.example',
    };
    const env = {
      CLOUD_WORKER_SECRET: 'sec_123',
      CLOUD_RUN_WORKFLOW: {} as any,
    };

    const out = await runDurableCloudWorkflow(payload, env, step, mockFetch);
    expect(out.status).toBe('completed');
    expect(out.total_tokens).toBe(230);
    expect(out.patches).toBe(1);
    expect(executedSteps).toContain('worker-complete');

    const completeCall = callbacks.find((c) => c.url.endsWith('/complete'));
    expect(completeCall).toBeTruthy();
    expect(completeCall!.body.pending_patches[0].path).toBe('src/util.ts');
    expect(completeCall!.body.pending_patches[0].content).toContain('return 42;');
  });

  it('halts cleanly when control check signals canceled', async () => {
    const callbacks: Array<{ url: string; body: any }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      callbacks.push({ url, body });
      if (url.endsWith('/control')) {
        return new Response(JSON.stringify({ ok: true, status: 'canceled', canceled: true }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const { step } = createStepRunner();
    const out = await runDurableCloudWorkflow(
      {
        run_id: 'crun_cancel_1',
        conversation_id: 'cc_1',
        user_id: 'u1',
        model_id: 'gemini-4-kripton',
        effort: 'low',
        execution_mode: 'execute',
        permission_profile: 'auto_approve',
        user_prompt: 'Cancel me',
        callback_base_url: 'https://api.example.com',
      },
      { CLOUD_WORKER_SECRET: 'sec_123', CLOUD_RUN_WORKFLOW: {} as any },
      step,
      mockFetch,
    );
    expect(out.status).toBe('canceled');
    const failCall = callbacks.find((c) => c.url.endsWith('/fail'));
    expect(failCall?.body?.canceled).toBe(true);
  });

  it('reconstructs workspaceFiles and pendingPatches deterministically across Workflow replay', async () => {
    const stepCache = new Map<string, unknown>();
    const execCounts = new Map<string, number>();
    let evictOnTurn1 = true;

    const replayStep: WorkflowStep = {
      async do<T>(name: string, configOrCb: any, maybeCb?: any): Promise<T> {
        if (evictOnTurn1 && (name === 'turn-1-control' || name === 'worker-fail')) {
          throw new Error('SIMULATED_ISOLATE_EVICTION');
        }
        if (stepCache.has(name)) {
          return stepCache.get(name) as T;
        }
        execCounts.set(name, (execCounts.get(name) ?? 0) + 1);
        const cb = typeof configOrCb === 'function' ? configOrCb : maybeCb;
        const result = await cb();
        stepCache.set(name, result);
        return result;
      },
      async sleep(name: string) {
        execCounts.set(`sleep:${name}`, (execCounts.get(`sleep:${name}`) ?? 0) + 1);
      },
    };

    const llmTurnsSeen: Array<{ turnCall: number; messages: any[] }> = [];
    const callbacks: Array<{ url: string; body: any }> = [];
    let llmCall = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      callbacks.push({ url, body });

      if (url.endsWith('/control')) {
        return new Response(JSON.stringify({ ok: true, status: 'running', canceled: false }), { status: 200 });
      }
      if (url.endsWith('/llm-turn')) {
        llmCall += 1;
        llmTurnsSeen.push({ turnCall: llmCall, messages: body?.messages || [] });
        if (llmCall === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              content: '',
              reasoning: '',
              tool_calls: [
                {
                  id: 'tc_edit_1',
                  type: 'function',
                  function: {
                    name: 'edit_workspace_file',
                    arguments: JSON.stringify({
                      path: 'src/util.ts',
                      target: 'return 1;',
                      replacement: 'return 42;',
                      summary: 'Return 42',
                    }),
                  },
                },
              ],
              usage: { total_tokens: 50 },
              provider_tier: 'tier3-core',
            }),
            { status: 200 },
          );
        }
        if (llmCall === 2) {
          return new Response(
            JSON.stringify({
              ok: true,
              content: '',
              reasoning: '',
              tool_calls: [
                {
                  id: 'tc_read_1',
                  type: 'function',
                  function: {
                    name: 'read_workspace_file',
                    arguments: JSON.stringify({ path: 'src/util.ts' }),
                  },
                },
              ],
              usage: { total_tokens: 40 },
              provider_tier: 'tier3-core',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            content: 'Verified replay result.',
            reasoning: '',
            tool_calls: [],
            usage: { total_tokens: 30 },
            provider_tier: 'tier3-core',
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const payload: CloudRunDispatchPayload = {
      run_id: 'crun_replay_1',
      conversation_id: 'cconv_replay_1',
      user_id: 'u1',
      model_id: 'gemini-4-kripton',
      effort: 'low',
      execution_mode: 'execute',
      permission_profile: 'auto_approve',
      user_prompt: 'Edit then read src/util.ts across isolate eviction',
      workspace_context: {
        workspace_name: 'repo',
        files: [{ path: 'src/util.ts', content: 'export function answer() { return 1; }' }],
      },
      callback_base_url: 'https://api.example.com',
    };
    const env: CloudWorkerEnv = {
      CLOUD_WORKER_SECRET: 'sec_replay',
      CLOUD_RUN_WORKFLOW: {} as any,
    };
    const fixedStartMs = 1_700_000_000_000;

    // Pass 1: evicts at turn-1-control after turn-0-tool-0 was persisted in stepCache
    await expect(runDurableCloudWorkflow(payload, env, replayStep, mockFetch, fixedStartMs)).rejects.toThrow(
      'SIMULATED_ISOLATE_EVICTION',
    );
    const cachedToolStep = stepCache.get('turn-0-tool-0') as { fileMutation?: { patch?: { id?: string } } };
    const cachedPatchId = cachedToolStep?.fileMutation?.patch?.id;
    expect(cachedPatchId).toMatch(/^cpatch_/);

    // Pass 2: replay from stepCache in a fresh Workflow function invocation
    evictOnTurn1 = false;
    const out = await runDurableCloudWorkflow(payload, env, replayStep, mockFetch, fixedStartMs);
    expect(out.status).toBe('completed');
    expect(out.patches).toBe(1);
    expect(out.total_tokens).toBe(120);
    expect(execCounts.get('turn-0-tool-0')).toBe(1);

    // Turn 2's LLM request (3rd LLM call) must contain the read_workspace_file output showing updated code
    const thirdLlm = llmTurnsSeen.find((t) => t.turnCall === 3);
    const readMsg = thirdLlm?.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc_read_1');
    expect(readMsg).toBeTruthy();
    expect(JSON.parse(readMsg.content).content).toBe('export function answer() { return 42; }');

    const completeCall = callbacks.find((c) => c.url.endsWith('/complete'));
    expect(completeCall).toBeTruthy();
    expect(completeCall!.body.started_at_ms).toBe(fixedStartMs);
    expect(completeCall!.body.pending_patches).toHaveLength(1);
    expect(completeCall!.body.pending_patches[0].id).toBe(cachedPatchId);
    expect(completeCall!.body.pending_patches[0].content).toBe('export function answer() { return 42; }');
  });

  it('terminates workflow via signed endpoint, preserves literal $ patterns in edit_workspace_file, and supports externalized files', async () => {
    let terminatedId: string | null = null;
    const fakeEnv: CloudWorkerEnv = {
      CLOUD_WORKER_SECRET: 'sec_term_test',
      CLOUD_RUN_WORKFLOW: {
        create: async ({ id }: any) => ({ id, status: async () => ({ status: 'queued' }) }),
        get: async (id: string) => ({
          id,
          status: async () => ({ status: 'running' }),
          terminate: async () => {
            terminatedId = id;
          },
        }),
      },
    };
    const handler = createWorkerHandler();
    const termPath = '/v1/worker/runs/crun_term_1/terminate';
    const hdrs = await signWorkerRequestWeb('sec_term_test', 'POST', termPath, '{}');
    const termResp = await handler.fetch(
      new Request(`https://worker.example.workers.dev${termPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hdrs },
        body: '{}',
      }),
      fakeEnv,
    );
    expect(termResp.status).toBe(200);
    expect(terminatedId).toBe('crun_term_1');

    let llmCalls = 0;
    let completePayload: any = null;
    const extFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url.endsWith('/control')) {
        return new Response(JSON.stringify({ ok: true, status: 'running', canceled: false }), { status: 200 });
      }
      if (url.includes('/file?path=src%2Fmoney.ts')) {
        return new Response(JSON.stringify({ ok: true, path: 'src/money.ts', content: 'export const price = "$1";\n' }), { status: 200 });
      }
      if (url.endsWith('/llm-turn')) {
        llmCalls++;
        if (llmCalls === 1) {
          // Verify trailing duplicate history user prompt was deduplicated
          expect(body.messages.filter((m: any) => m.role === 'user')).toHaveLength(1);
          return new Response(
            JSON.stringify({
              ok: true,
              content: '',
              reasoning: '',
              tool_calls: [
                {
                  id: 'tc_dollar',
                  type: 'function',
                  function: {
                    name: 'edit_workspace_file',
                    arguments: JSON.stringify({ path: 'src/money.ts', target: '"$1"', replacement: '"$$100 $&"' }),
                  },
                },
              ],
              usage: { total_tokens: 40 },
              finish_reason: 'tool_calls',
              provider_tier: 'tier3-core',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            content: 'Updated literal dollar pattern.',
            reasoning: '',
            tool_calls: [],
            usage: { total_tokens: 20 },
            finish_reason: 'stop',
            provider_tier: 'tier3-core',
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/complete')) completePayload = body;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const step: WorkflowStep = {
      do: async (_n: any, a: any, b?: any) => (typeof a === 'function' ? a() : b()),
      sleep: async () => {},
    };
    const wfOut = await runDurableCloudWorkflow(
      {
        run_id: 'crun_ext_1',
        conversation_id: 'conv_1',
        user_id: 'usr_1',
        model_id: 'gemini-4-kripton',
        effort: 'low',
        execution_mode: 'execute',
        permission_profile: 'auto_approve',
        user_prompt: 'Update price',
        history: [{ role: 'user', content: 'Update price' }],
        workspace_context: { workspace_name: 'repo', tree_lines: ['src/money.ts'], files_external: true, files: [] },
        callback_base_url: 'https://api.example.com',
      },
      fakeEnv,
      step,
      extFetch,
    );
    expect(wfOut.status).toBe('completed');
    expect(completePayload.pending_patches[0].content).toBe('export const price = "$$100 $&";\n');
  });
});

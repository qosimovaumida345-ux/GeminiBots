import { WorkflowEntrypoint } from 'cloudflare:workers';
import type {
  CloudRunDispatchPayload,
  CloudWorkerEnv,
  WorkflowEvent,
  WorkflowStep,
} from './cfTypes.js';
import { signWorkerRequestWeb } from './crypto.js';

export interface WorkerPatchRecord {
  id: string;
  path: string;
  action: 'upsert' | 'delete';
  content?: string;
  before_content?: string;
  unified_diff: string;
  summary: string;
  status: 'pending';
  created_at: string;
}

interface ToolStepResult {
  out: Record<string, any>;
  fileMutation?:
    | { action: 'upsert'; path: string; content: string; patch: WorkerPatchRecord }
    | { action: 'delete'; path: string; patch: WorkerPatchRecord };
}

const WORKER_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_workspace_files',
      description: 'List paths currently present in the uploaded project workspace snapshot.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_workspace_file',
      description: 'Read a file from the Cloud workspace snapshot.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_workspace_files',
      description: 'Search text across uploaded workspace files.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_workspace_file',
      description: 'Replace target text in a workspace file and queue a clean patch for Desktop.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_workspace_file',
      description: 'Create or overwrite a file in the Cloud workspace snapshot and queue its patch.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_workspace_file',
      description: 'Stage deletion of a workspace file as a patch.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_workspace',
      description: 'Search regex/literal patterns across Cloud workspace files.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          path_prefix: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_file_patch',
      description: 'Propose creating, updating, or deleting a file cleanly.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          action: { type: 'string', enum: ['upsert', 'delete'] },
          content: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['path', 'action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_cloud_plan',
      description: 'Publish structured task checklist steps to the user.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'] },
              },
              required: ['title', 'status'],
            },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_focus',
      description: 'Update concise live status phase shown to user.',
      parameters: {
        type: 'object',
        properties: { focus: { type: 'string' } },
        required: ['focus'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_cloud_sandbox',
      description: 'Run an allowlisted command inside the remote Leapcell/CodeSandbox worker.',
      parameters: {
        type: 'object',
        properties: {
          executable: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
          timeout_ms: { type: 'integer' },
        },
        required: ['executable'],
      },
    },
  },
];

function sanitizeRelPath(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

function buildSimpleDiff(relPath: string, beforeStr: string, afterStr: string): string {
  const bLines = beforeStr ? beforeStr.split(/\r?\n/) : [];
  const aLines = afterStr ? afterStr.split(/\r?\n/) : [];
  return [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -1,${bLines.length} +1,${aLines.length} @@`,
    ...bLines.slice(0, 60).map((l) => `-${l}`),
    ...aLines.slice(0, 60).map((l) => `+${l}`),
  ].join('\n');
}

function sanitizeWorkerErrorText(raw: string): string {
  const input = String(raw || '').trim();
  if (!input) return 'Request failed';
  const sample = input.slice(0, 4096).toLowerCase();
  const isHtml =
    sample.includes('<!doctype html') ||
    sample.includes('<html') ||
    sample.includes('</html>') ||
    (sample.includes('<head') && sample.includes('<title')) ||
    (sample.includes('<style') && (sample.includes('blocked') || sample.includes('forbidden') || sample.includes('cloudflare')));
  if (!isHtml) {
    const clean = input.replace(/\s+/g, ' ');
    return clean.length > 360 ? `${clean.slice(0, 357)}...` : clean;
  }
  const preStripped = input
    .slice(0, 300_000)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');
  const bounded = preStripped.slice(0, 24_000);
  const cleanTag = (s?: string) =>
    String(s || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  const title = cleanTag(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(bounded)?.[1]);
  const h1 = cleanTag(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(bounded)?.[1]);
  const headline = title && h1 && title.toLowerCase() !== h1.toLowerCase() ? `${title}: ${h1}` : title || h1 || '';
  const stripped = cleanTag(bounded);
  const lower = stripped.toLowerCase();
  const idMatch = /\b(?:request|ray|incident)\s*(?:id|#)?[:#\s]+([a-z0-9_-]{6,48})\b/i.exec(stripped);
  let reason = headline || stripped.slice(0, 160) || 'Upstream returned an HTML error page';
  if (lower.includes('web application firewall') || /\bwaf\b/.test(lower)) {
    reason = headline ? `${headline} — Blocked by website firewall (WAF)` : 'Blocked by website firewall (WAF)';
  } else if (lower.includes('cloudflare') && (lower.includes('blocked') || lower.includes('attention required'))) {
    reason = headline ? `${headline} — Blocked by Cloudflare protection` : 'Blocked by Cloudflare protection';
  }
  const full = idMatch?.[1] && !reason.includes(idMatch[1]) ? `${reason} (ID: ${idMatch[1]})` : reason;
  return full.length > 280 ? `${full.slice(0, 277)}...` : full;
}

async function signedCloudCall(
  fetchFn: typeof fetch,
  baseUrl: string,
  secret: string,
  method: string,
  pathAndQuery: string,
  bodyObj?: unknown,
  timeoutMs = 30_000,
): Promise<any> {
  const rawBody = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const sigHeaders = await signWorkerRequestWeb(secret, method, pathAndQuery, rawBody);
  const resp = await fetchFn(`${baseUrl}${pathAndQuery}`, {
    method,
    headers: {
      ...(bodyObj !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...sigHeaders,
    },
    ...(bodyObj !== undefined ? { body: rawBody } : {}),
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Cloud callback ${method} ${pathAndQuery} failed (${resp.status}): ${sanitizeWorkerErrorText(errText)}`);
  }
  return resp.json().catch(() => ({}));
}

async function executeRemoteSandbox(
  fetchFn: typeof fetch,
  sandboxUrl: string,
  sandboxToken: string,
  runId: string,
  workspaceFiles: Map<string, string>,
  executable: string,
  args: string[],
  timeoutMs: number,
) {
  const base = sandboxUrl.replace(/\/+$/, '');
  const hdrs: Record<string, string> = { 'Content-Type': 'application/json' };
  if (sandboxToken) hdrs.Authorization = `Bearer ${sandboxToken}`;

  const createResp = await fetchFn(`${base}/v1/sandboxes`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ repo_url: `cloud://${runId}`, commit_sha: 'worker', ttl_minutes: 5 }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!createResp.ok) {
    return { ok: false, exit_code: -1, stdout: '', stderr: `Sandbox create failed (${createResp.status})`, timed_out: false };
  }
  const created = (await createResp.json()) as { id: string };
  try {
    const filesObj: Record<string, string> = {};
    for (const [k, v] of workspaceFiles.entries()) filesObj[k] = v;
    const coResp = await fetchFn(`${base}/v1/sandboxes/${created.id}/checkout`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ files: filesObj }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!coResp.ok) {
      return { ok: false, exit_code: -1, stdout: '', stderr: `Sandbox checkout failed (${coResp.status})`, timed_out: false };
    }
    const execResp = await fetchFn(`${base}/v1/sandboxes/${created.id}/exec`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ executable, args, timeout_ms: timeoutMs }),
      signal: AbortSignal.timeout(Math.max(10_000, timeoutMs + 15_000)),
    });
    const rJson = (await execResp.json().catch(() => ({}))) as any;
    return {
      ok: rJson.exit_code === 0 && !rJson.timed_out,
      exit_code: rJson.exit_code ?? null,
      stdout: String(rJson.stdout || ''),
      stderr: String(rJson.stderr || ''),
      timed_out: Boolean(rJson.timed_out),
      mode: 'remote_sandbox',
    };
  } finally {
    await fetchFn(`${base}/v1/sandboxes/${created.id}`, {
      method: 'DELETE',
      headers: sandboxToken ? { Authorization: `Bearer ${sandboxToken}` } : {},
    }).catch(() => {});
  }
}

export async function runDurableCloudWorkflow(
  payload: CloudRunDispatchPayload,
  env: CloudWorkerEnv,
  step: WorkflowStep,
  fetchFn: typeof fetch = fetch,
  startedAtMsInput?: number,
): Promise<{ status: string; run_id: string; total_tokens: number; patches: number }> {
  const callbackBase = String(payload.callback_base_url || env.CLOUD_PUBLIC_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const workerSecret = String(env.CLOUD_WORKER_SECRET || '').trim();
  if (!callbackBase || !workerSecret) {
    throw new Error('Missing callback_base_url or CLOUD_WORKER_SECRET for Cloudflare Workflow');
  }

  const sandboxUrl = String(payload.sandbox_url || env.CLOUD_SANDBOX_URL || '').trim();
  const sandboxToken = String(payload.sandbox_auth_token || env.SANDBOX_AUTH_TOKEN || '').trim();
  const startedAtMs =
    typeof startedAtMsInput === 'number' && Number.isFinite(startedAtMsInput)
      ? startedAtMsInput
      : Date.now();
  const workspaceFiles = new Map<string, string>();
  const originalFiles = new Map<string, string>();
  const pendingPatches = new Map<string, WorkerPatchRecord>();

  for (const f of payload.workspace_context?.files || []) {
    const clean = sanitizeRelPath(f.path);
    if (clean) {
      workspaceFiles.set(clean, f.content);
      originalFiles.set(clean, f.content);
    }
  }

  const messages: Array<Record<string, any>> = [];
  if (payload.system_prompt?.trim()) {
    messages.push({ role: 'system', content: payload.system_prompt.trim() });
  } else {
    const treePreview = Array.isArray(payload.workspace_context?.tree_lines)
      ? payload.workspace_context!.tree_lines!.slice(0, 200).join('\n')
      : '';
    const extraWs = treePreview
      ? `\nWorkspace: ${payload.workspace_context?.workspace_name || 'project'}\nFiles:\n${treePreview}`
      : '';
    messages.push({
      role: 'system',
      content:
        'You are Gemini Minis Cloud Worker running on Cloudflare Workflows. Solve the user task accurately using workspace tools when files are provided.' +
        extraWs,
    });
  }
  const histList = Array.isArray(payload.history) ? [...payload.history] : [];
  if (
    histList.length > 0 &&
    histList[histList.length - 1]?.role === 'user' &&
    String(histList[histList.length - 1]?.content || '').trim() === payload.user_prompt.trim()
  ) {
    histList.pop();
  }
  for (const h of histList) {
    if (h?.content) messages.push({ role: h.role, content: h.content });
  }
  messages.push({ role: 'user', content: payload.user_prompt });

  let fullText = '';
  let reasoningText = '';
  let totalTokens = 0;
  let providerTier = 'tier3-core';
  const maxTurns = payload.goal_mode ? 24 : 12;
  let goalNudges = 0;

  try {
    await step.do('worker-step-started', async () => {
      await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
        kind: 'step_started',
        summary: 'Running durable execution inside Cloudflare Worker...',
        payload: { worker_mode: 'cloudflare_workflow', step: 1 },
      });
    });

    for (let turn = 0; turn < maxTurns; turn++) {
      const ctrl = await step.do(`turn-${turn}-control`, async () => {
        return signedCloudCall(
          fetchFn,
          callbackBase,
          workerSecret,
          'GET',
          `/v1/internal/worker/runs/${payload.run_id}/control`,
        );
      });

      if (ctrl?.canceled || ctrl?.status === 'canceled') {
        await step.do(`turn-${turn}-canceled`, async () => {
          await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/fail`, {
            error: 'Cloud run canceled by operator',
            canceled: true,
            partial_content: fullText,
            reasoning_summary: reasoningText || null,
            pending_patches: Array.from(pendingPatches.values()),
          });
        });
        return { status: 'canceled', run_id: payload.run_id, total_tokens: totalTokens, patches: pendingPatches.size };
      }

      if (Array.isArray(ctrl?.steering_messages)) {
        for (const note of ctrl.steering_messages) {
          messages.push({ role: 'user', content: `[LIVE OPERATOR STEERING]: ${note}` });
        }
      }

      const llmRes = await step.do(
        `turn-${turn}-llm`,
        {
          retries: { limit: 2, delay: '2 seconds', backoff: 'exponential' },
          timeout: '2 minutes',
        },
        async () => {
          return signedCloudCall(
            fetchFn,
            callbackBase,
            workerSecret,
            'POST',
            `/v1/internal/worker/runs/${payload.run_id}/llm-turn`,
            {
              model_id: payload.model_id,
              messages,
              tools: payload.execution_mode === 'plan_only' ? undefined : WORKER_TOOLS,
              effort: payload.effort,
              temperature: payload.temperature,
            },
            95_000,
          );
        },
      );

      const content = String(llmRes?.content || '');
      const reasoning = String(llmRes?.reasoning || '');
      const toolCalls = Array.isArray(llmRes?.tool_calls) ? llmRes.tool_calls : [];
      providerTier = String(llmRes?.provider_tier || providerTier);
      totalTokens += Number(llmRes?.usage?.total_tokens || 0);

      if (reasoning) {
        reasoningText = reasoningText ? `${reasoningText}\n${reasoning}` : reasoning;
        await step.do(`turn-${turn}-reasoning-ev`, async () => {
          await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
            kind: 'reasoning_delta',
            summary: 'Reasoning',
            payload: { delta: reasoning },
          });
        });
      }

      const visibleContent = content.replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/g, '');
      if (visibleContent) {
        fullText = fullText ? `${fullText}\n\n${visibleContent}` : visibleContent;
        await step.do(`turn-${turn}-token-ev`, async () => {
          await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
            kind: 'token_delta',
            summary: 'Response chunk',
            payload: { delta: fullText === visibleContent ? visibleContent : `\n\n${visibleContent}` },
          });
        });
      }

      if (toolCalls.length === 0 || payload.execution_mode === 'plan_only') {
        if (
          payload.goal_mode &&
          payload.execution_mode !== 'plan_only' &&
          goalNudges < 3 &&
          turn + 1 < maxTurns &&
          !content.includes('<!-- GOAL_COMPLETE -->') &&
          !content.includes('<!-- GOAL_CANCELLED -->')
        ) {
          goalNudges += 1;
          messages.push({ role: 'assistant', content });
          messages.push({
            role: 'user',
            content: 'GOAL MODE CONTINUATION: Complete all edits and end your verified summary with <!-- GOAL_COMPLETE -->.',
          });
          continue;
        }
        break;
      }

      messages.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });

      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const toolName = String(tc?.function?.name || '');
        let args: Record<string, any> = {};
        try {
          args = JSON.parse(String(tc?.function?.arguments || '{}'));
        } catch {
          args = {};
        }

        const stepRes = await step.do<ToolStepResult>(`turn-${turn}-tool-${i}`, async () => {
          const toolTarget = String(args.path || args.query || args.executable || '').trim();
          const startDetail = toolTarget ? `${toolName}: ${toolTarget}` : `Worker running ${toolName}`;
          await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
            kind: 'tool_started',
            summary: startDetail,
            payload: {
              tool: toolName,
              tool_call_id: tc.id,
              target: toolTarget || undefined,
              detail: startDetail,
              cloud_run: true,
            },
          });

          let out: Record<string, any> = { ok: false, error: `Unknown tool ${toolName}` };
          let fileMutation: ToolStepResult['fileMutation'] = undefined;
          if (toolName === 'list_workspace_files') {
            if (workspaceFiles.size > 0) {
              out = { ok: true, files: Array.from(workspaceFiles.keys()) };
            } else if (payload.workspace_context?.files_external) {
              const remoteFiles = await signedCloudCall(
                fetchFn,
                callbackBase,
                workerSecret,
                'GET',
                `/v1/internal/worker/runs/${payload.run_id}/files?limit=400`,
              ).catch(() => null);
              out = remoteFiles?.files
                ? { ok: true, files: remoteFiles.files.map((f: any) => f.path), total: remoteFiles.total }
                : { ok: true, files: payload.workspace_context.tree_lines || [] };
            } else {
              out = { ok: true, files: Array.from(workspaceFiles.keys()) };
            }
          } else if (toolName === 'read_workspace_file') {
            const p = sanitizeRelPath(args.path);
            let data = p ? workspaceFiles.get(p) : undefined;
            if (data === undefined && p && payload.workspace_context?.files_external) {
              const rf = await signedCloudCall(
                fetchFn,
                callbackBase,
                workerSecret,
                'GET',
                `/v1/internal/worker/runs/${payload.run_id}/file?path=${encodeURIComponent(p)}`,
              ).catch(() => null);
              if (rf && typeof rf.content === 'string') {
                data = rf.content;
              }
            }
            out = p && data !== undefined ? { ok: true, path: p, content: data } : { ok: false, error: `File not found: ${p || args.path}` };
          } else if (toolName === 'search_workspace_files' || toolName === 'grep_workspace') {
            const q = String(args.query || '').toLowerCase();
            const prefix = String(args.path_prefix || '').trim().toLowerCase();
            const limit = Math.min(80, Math.max(1, Number(args.limit || 40)));
            const hits: Array<{ path: string; line: number; text: string }> = [];
            for (const [p, data] of workspaceFiles.entries()) {
              if (prefix && !p.toLowerCase().startsWith(prefix)) continue;
              const lines = data.split(/\r?\n/);
              for (let li = 0; li < lines.length; li++) {
                if (lines[li].toLowerCase().includes(q)) {
                  hits.push({ path: p, line: li + 1, text: lines[li].slice(0, 180) });
                  if (hits.length >= limit) break;
                }
              }
              if (hits.length >= limit) break;
            }
            out = { ok: true, hits };
          } else if (toolName === 'update_cloud_plan') {
            const steps = Array.isArray(args.steps) ? args.steps : [];
            await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
              kind: 'plan_updated',
              summary: `Updated plan (${steps.length} step(s))`,
              payload: { steps, cloud_run: true },
            }).catch(() => {});
            out = { ok: true, count: steps.length };
          } else if (toolName === 'update_focus') {
            const focus = String(args.focus || '').trim();
            if (focus) {
              await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
                kind: 'focus_updated',
                summary: focus,
                payload: { focus, cloud_run: true },
              }).catch(() => {});
            }
            out = { ok: true, focus };
          } else if (toolName === 'edit_workspace_file' || toolName === 'write_workspace_file' || toolName === 'propose_file_patch') {
            const p = sanitizeRelPath(args.path);
            if (!p) {
              out = { ok: false, error: `Invalid relative path: ${args.path}` };
            } else if (toolName === 'propose_file_patch' && String(args.action || 'upsert') === 'delete') {
              const before = originalFiles.get(p) ?? '';
              const patch: WorkerPatchRecord = {
                id: `cpatch_${crypto.randomUUID()}`,
                path: p,
                action: 'delete',
                before_content: before,
                unified_diff: buildSimpleDiff(p, before, ''),
                summary: String(args.summary || `Deleted ${p}`),
                status: 'pending',
                created_at: new Date().toISOString(),
              };
              fileMutation = { action: 'delete', path: p, patch };
              out = { ok: true, path: p, staged_delete: true };
            } else {
              const before = originalFiles.get(p) ?? '';
              let current = workspaceFiles.get(p) ?? '';
              if (toolName === 'edit_workspace_file' && !workspaceFiles.has(p) && payload.workspace_context?.files_external) {
                const rf = await signedCloudCall(
                  fetchFn,
                  callbackBase,
                  workerSecret,
                  'GET',
                  `/v1/internal/worker/runs/${payload.run_id}/file?path=${encodeURIComponent(p)}`,
                ).catch(() => null);
                if (rf && typeof rf.content === 'string') current = rf.content;
              }
              let nextContent = '';
              let failedEdit = false;
              if (toolName === 'edit_workspace_file') {
                const tgt = String(args.target || '');
                const tgtIdx = tgt ? current.indexOf(tgt) : -1;
                if (!tgt || tgtIdx === -1) {
                  out = { ok: false, error: `Target snippet not found in ${p}` };
                  failedEdit = true;
                } else {
                  nextContent =
                    current.slice(0, tgtIdx) + String(args.replacement ?? '') + current.slice(tgtIdx + tgt.length);
                }
              } else {
                nextContent = String(args.content ?? '');
              }
              if (!failedEdit) {
                const patch: WorkerPatchRecord = {
                  id: `cpatch_${crypto.randomUUID()}`,
                  path: p,
                  action: 'upsert',
                  content: nextContent,
                  before_content: before,
                  unified_diff: buildSimpleDiff(p, before, nextContent),
                  summary: String(args.summary || `Updated ${p}`),
                  status: 'pending',
                  created_at: new Date().toISOString(),
                };
                if (payload.workspace_context?.files_external) {
                  await signedCloudCall(
                    fetchFn,
                    callbackBase,
                    workerSecret,
                    'POST',
                    `/v1/internal/worker/runs/${payload.run_id}/patches`,
                    {
                      action: 'write',
                      path: p,
                      content: nextContent,
                    },
                  ).catch(() => {});
                } else {
                  await signedCloudCall(
                    fetchFn,
                    callbackBase,
                    workerSecret,
                    'POST',
                    `/v1/internal/worker/runs/${payload.run_id}/events`,
                    {
                      kind: 'file_patch',
                      summary: `Proposed cloud patch: ${p}`,
                      payload: { patch, cloud_run: true },
                    },
                  ).catch(() => {});
                }
                fileMutation = { action: 'upsert', path: p, content: nextContent, patch };
                out = { ok: true, path: p, staged_patch: true };
              }
            }
          } else if (toolName === 'delete_workspace_file') {
            const p = sanitizeRelPath(args.path);
            if (!p) {
              out = { ok: false, error: `Invalid relative path: ${args.path}` };
            } else {
              const before = originalFiles.get(p) ?? '';
              const patch: WorkerPatchRecord = {
                id: `cpatch_${crypto.randomUUID()}`,
                path: p,
                action: 'delete',
                before_content: before,
                unified_diff: buildSimpleDiff(p, before, ''),
                summary: String(args.summary || `Deleted ${p}`),
                status: 'pending',
                created_at: new Date().toISOString(),
              };
              fileMutation = { action: 'delete', path: p, patch };
              out = { ok: true, path: p, staged_delete: true };
            }
          } else if (toolName === 'run_cloud_sandbox') {
            if (sandboxUrl && sandboxToken) {
              out = await executeRemoteSandbox(
                fetchFn,
                sandboxUrl,
                sandboxToken,
                payload.run_id,
                workspaceFiles,
                String(args.executable || ''),
                Array.isArray(args.args) ? args.args.map(String) : [],
                Math.min(60_000, Math.max(500, Number(args.timeout_ms || 20_000))),
              );
            } else {
              out = await signedCloudCall(
                fetchFn,
                callbackBase,
                workerSecret,
                'POST',
                `/v1/internal/worker/runs/${payload.run_id}/verify`,
                {
                  executable: String(args.executable || ''),
                  args: Array.isArray(args.args) ? args.args.map(String) : [],
                  timeout_ms: Math.min(60_000, Math.max(500, Number(args.timeout_ms || 20_000))),
                },
                65_000,
              ).catch((err: any) => ({
                ok: false,
                exit_code: -1,
                stdout: '',
                stderr: sanitizeWorkerErrorText(String(err?.message || err || 'Cloud sandbox verification failed')),
                timed_out: false,
              }));
            }
          }

          const previewStr = JSON.stringify(out).slice(0, 320);
          await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/events`, {
            kind: 'tool_completed',
            summary: `Worker finished ${toolName}`,
            payload: {
              tool: toolName,
              tool_call_id: tc.id,
              ok: Boolean(out?.ok),
              output_preview: previewStr,
              cloud_run: true,
            },
          });
          return { out, ...(fileMutation ? { fileMutation } : {}) };
        });

        if (stepRes.fileMutation?.action === 'upsert') {
          workspaceFiles.set(stepRes.fileMutation.path, stepRes.fileMutation.content);
          pendingPatches.set(stepRes.fileMutation.path, stepRes.fileMutation.patch);
        } else if (stepRes.fileMutation?.action === 'delete') {
          workspaceFiles.delete(stepRes.fileMutation.path);
          pendingPatches.set(stepRes.fileMutation.path, stepRes.fileMutation.patch);
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(stepRes.out),
        });
      }
    }

    const finalPatches = Array.from(pendingPatches.values());
    await step.do('worker-complete', async () => {
      await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/complete`, {
        final_text: fullText,
        reasoning_summary: reasoningText || null,
        pending_patches: finalPatches,
        generated_images: [],
        citations: [],
        provider_tier: providerTier,
        total_tokens: totalTokens,
        started_at_ms: startedAtMs,
      });
    });
    return {
      status: 'completed',
      run_id: payload.run_id,
      total_tokens: totalTokens,
      patches: finalPatches.length,
    };
  } catch (err: any) {
    const errMsg = sanitizeWorkerErrorText(String(err?.message || err || 'Cloudflare Workflow failed'));
    await step
      .do('worker-fail', async () => {
        await signedCloudCall(fetchFn, callbackBase, workerSecret, 'POST', `/v1/internal/worker/runs/${payload.run_id}/fail`, {
          error: errMsg,
          partial_content: fullText,
          reasoning_summary: reasoningText || null,
          pending_patches: Array.from(pendingPatches.values()),
        });
      })
      .catch(() => {});
    throw err;
  }
}

export class CloudRunWorkflow extends WorkflowEntrypoint<CloudWorkerEnv, CloudRunDispatchPayload> {
  async run(event: WorkflowEvent<CloudRunDispatchPayload>, step: WorkflowStep) {
    const startedAtMs = event.timestamp instanceof Date ? event.timestamp.getTime() : Date.now();
    return runDurableCloudWorkflow(event.payload, this.env, step, fetch, startedAtMs);
  }
}

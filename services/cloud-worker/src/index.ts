import type { CloudRunDispatchPayload, CloudWorkerEnv } from './cfTypes.js';
import {
  WORKER_SIG_HEADER,
  WORKER_TS_HEADER,
  verifyWorkerRequestSignatureWeb,
} from './crypto.js';
export { CloudRunWorkflow, runDurableCloudWorkflow } from './workflow.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function createWorkerHandler() {
  return {
    async fetch(request: Request, env: CloudWorkerEnv): Promise<Response> {
      const url = new URL(request.url);
      const pathAndQuery = `${url.pathname}${url.search}`;

      if (request.method === 'GET' && url.pathname === '/healthz') {
        return jsonResponse({
          ok: true,
          service: 'gemini-minis-cloud-worker',
          runtime: 'cloudflare_workflows',
          version: env.WORKER_VERSION || '1.1.0',
          workflow_bound: Boolean(env.CLOUD_RUN_WORKFLOW),
        });
      }

      if (request.method === 'POST' && url.pathname === '/v1/worker/runs/dispatch') {
        const rawBody = await request.text();
        const check = await verifyWorkerRequestSignatureWeb({
          secret: env.CLOUD_WORKER_SECRET || '',
          method: 'POST',
          pathAndQuery,
          rawBody,
          timestampHeader: request.headers.get(WORKER_TS_HEADER),
          signatureHeader: request.headers.get(WORKER_SIG_HEADER),
        });
        if (!check.valid) {
          return jsonResponse(
            { ok: false, error: 'Unauthorized worker dispatch', code: check.reason },
            check.reason === 'worker_secret_not_configured' ? 503 : 401,
          );
        }

        let payload: CloudRunDispatchPayload;
        try {
          payload = JSON.parse(rawBody || '{}');
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid JSON dispatch payload' }, 400);
        }
        if (!payload?.run_id || !payload?.user_prompt) {
          return jsonResponse({ ok: false, error: 'run_id and user_prompt are required' }, 400);
        }

        try {
          const instance = await env.CLOUD_RUN_WORKFLOW.create({
            id: payload.run_id,
            params: payload,
          });
          return jsonResponse(
            {
              ok: true,
              accepted: true,
              run_id: payload.run_id,
              workflow_id: instance.id,
            },
            202,
          );
        } catch (err: any) {
          return jsonResponse(
            { ok: false, error: String(err?.message || err || 'Workflow dispatch failed') },
            500,
          );
        }
      }

      const statusMatch = url.pathname.match(/^\/v1\/worker\/runs\/([^/]+)\/status$/);
      if (request.method === 'GET' && statusMatch) {
        const check = await verifyWorkerRequestSignatureWeb({
          secret: env.CLOUD_WORKER_SECRET || '',
          method: 'GET',
          pathAndQuery,
          rawBody: '',
          timestampHeader: request.headers.get(WORKER_TS_HEADER),
          signatureHeader: request.headers.get(WORKER_SIG_HEADER),
        });
        if (!check.valid) {
          return jsonResponse({ ok: false, error: 'Unauthorized status query', code: check.reason }, 401);
        }
        const runId = decodeURIComponent(statusMatch[1]);
        try {
          const instance = await env.CLOUD_RUN_WORKFLOW.get(runId);
          const st = await instance.status();
          return jsonResponse({ ok: true, run_id: runId, workflow: st });
        } catch (err: any) {
          return jsonResponse(
            { ok: false, run_id: runId, error: String(err?.message || err || 'Workflow status lookup failed') },
            404,
          );
        }
      }

      const termMatch = url.pathname.match(/^\/v1\/worker\/runs\/([^/]+)\/terminate$/);
      if (request.method === 'POST' && termMatch) {
        const rawBody = await request.text();
        const check = await verifyWorkerRequestSignatureWeb({
          secret: env.CLOUD_WORKER_SECRET || '',
          method: 'POST',
          pathAndQuery,
          rawBody,
          timestampHeader: request.headers.get(WORKER_TS_HEADER),
          signatureHeader: request.headers.get(WORKER_SIG_HEADER),
        });
        if (!check.valid) {
          return jsonResponse({ ok: false, error: 'Unauthorized terminate request', code: check.reason }, 401);
        }
        const runId = decodeURIComponent(termMatch[1]);
        try {
          const instance = await env.CLOUD_RUN_WORKFLOW.get(runId);
          if (typeof instance.terminate === 'function') {
            await instance.terminate();
          }
          return jsonResponse({ ok: true, run_id: runId, terminated: true });
        } catch (err: any) {
          return jsonResponse(
            { ok: false, run_id: runId, error: String(err?.message || err || 'Workflow terminate failed') },
            404,
          );
        }
      }

      return jsonResponse({ error: 'Not found' }, 404);
    },
  };
}

export default createWorkerHandler();

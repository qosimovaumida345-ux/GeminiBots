import crypto from 'node:crypto';

export const WORKER_SIG_HEADER = 'x-worker-signature';
export const WORKER_TS_HEADER = 'x-worker-timestamp';
export const WORKER_SIG_WINDOW_SEC = 120;

export type MemoryPressureLevel = 'ok' | 'warn' | 'critical';

export interface CloudMemoryTelemetry {
  rss_mb: number;
  heap_used_mb: number;
  heap_total_mb: number;
  limit_mb: number;
  warn_mb: number;
  critical_mb: number;
  pressure: MemoryPressureLevel;
}

export interface EndpointProbeResult {
  reachable: boolean;
  status: number | null;
  latency_ms: number;
  detail?: Record<string, any> | null;
  error?: string;
}

export function sha256Hex(raw?: string | Buffer | null): string {
  const buf = Buffer.isBuffer(raw)
    ? raw
    : typeof raw === 'string'
      ? Buffer.from(raw, 'utf8')
      : Buffer.alloc(0);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function computeWorkerCanonical(
  method: string,
  pathAndQuery: string,
  timestamp: string | number,
  bodySha256: string,
): string {
  return [
    method.toUpperCase(),
    pathAndQuery,
    String(timestamp).trim(),
    bodySha256.toLowerCase(),
  ].join('\n');
}

export function signWorkerRequest(
  secret: string,
  method: string,
  pathAndQuery: string,
  rawBody: string | Buffer | null = '',
  timestampSec = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const ts = String(timestampSec);
  const digest = sha256Hex(rawBody);
  const canonical = computeWorkerCanonical(method, pathAndQuery, ts, digest);
  const sig = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  return {
    [WORKER_TS_HEADER]: ts,
    [WORKER_SIG_HEADER]: sig,
  };
}

export function verifyWorkerRequestSignature(params: {
  secret: string;
  method: string;
  pathAndQuery: string;
  rawBody?: string | Buffer | null;
  timestampHeader?: string | string[] | null;
  signatureHeader?: string | string[] | null;
  nowMs?: number;
}): { valid: boolean; reason?: string } {
  const secret = (params.secret || '').trim();
  if (!secret) {
    return { valid: false, reason: 'worker_secret_not_configured' };
  }
  const tsRaw = Array.isArray(params.timestampHeader)
    ? params.timestampHeader[0]
    : params.timestampHeader;
  const sigRaw = Array.isArray(params.signatureHeader)
    ? params.signatureHeader[0]
    : params.signatureHeader;
  const tsStr = String(tsRaw || '').trim();
  const sigStr = String(sigRaw || '').trim().toLowerCase();

  if (!tsStr || !sigStr) {
    return { valid: false, reason: 'missing_worker_signature_headers' };
  }
  if (!/^\d+$/.test(tsStr)) {
    return { valid: false, reason: 'invalid_worker_timestamp' };
  }
  const tsSec = Number(tsStr);
  if (!Number.isSafeInteger(tsSec) || tsSec <= 0) {
    return { valid: false, reason: 'invalid_worker_timestamp' };
  }
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsSec) > WORKER_SIG_WINDOW_SEC) {
    return { valid: false, reason: 'worker_timestamp_expired' };
  }
  if (!/^[a-f0-9]{64}$/.test(sigStr)) {
    return { valid: false, reason: 'malformed_worker_signature' };
  }

  const expected = computeWorkerCanonical(
    params.method,
    params.pathAndQuery,
    tsStr,
    sha256Hex(params.rawBody ?? ''),
  );
  const expectedSig = crypto.createHmac('sha256', secret).update(expected, 'utf8').digest('hex');
  const a = Buffer.from(sigStr, 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'worker_signature_mismatch' };
  }
  return { valid: true };
}

export function getCloudMemoryTelemetry(opts?: {
  limitMb?: number;
  warnMb?: number;
  criticalMb?: number;
  memoryUsageProvider?: () => { rss: number; heapUsed: number; heapTotal: number };
}): CloudMemoryTelemetry {
  const usage = opts?.memoryUsageProvider ? opts.memoryUsageProvider() : process.memoryUsage();
  const rssMb = Math.round((usage.rss / (1024 * 1024)) * 10) / 10;
  const heapUsedMb = Math.round((usage.heapUsed / (1024 * 1024)) * 10) / 10;
  const heapTotalMb = Math.round((usage.heapTotal / (1024 * 1024)) * 10) / 10;
  const limitMb = Math.max(128, Number(opts?.limitMb ?? process.env.CLOUD_MEMORY_LIMIT_MB ?? 512) || 512);
  const warnMb = Math.max(64, Number(opts?.warnMb ?? process.env.CLOUD_RAM_WARN_MB ?? 370) || 370);
  const criticalMb = Math.max(
    warnMb + 20,
    Number(opts?.criticalMb ?? process.env.CLOUD_RAM_CRITICAL_MB ?? 430) || 430,
  );
  const pressure: MemoryPressureLevel =
    rssMb >= criticalMb ? 'critical' : rssMb >= warnMb ? 'warn' : 'ok';

  return {
    rss_mb: rssMb,
    heap_used_mb: heapUsedMb,
    heap_total_mb: heapTotalMb,
    limit_mb: limitMb,
    warn_mb: warnMb,
    critical_mb: criticalMb,
    pressure,
  };
}

export async function probeEndpointHealth(
  url: string,
  headers: Record<string, string> = {},
  fetchFn: typeof fetch = fetch,
  timeoutMs = 2500,
): Promise<EndpointProbeResult> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(300, timeoutMs));
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: ctrl.signal,
    });
    const latency_ms = Date.now() - started;
    const text = await resp.text().catch(() => '');
    let detail: Record<string, any> | null = null;
    try {
      detail = JSON.parse(text);
    } catch {
      detail = null;
    }
    return {
      reachable: resp.ok,
      status: resp.status,
      latency_ms,
      detail,
      ...(resp.ok ? {} : { error: `HTTP ${resp.status}` }),
    };
  } catch (err: any) {
    return {
      reachable: false,
      status: null,
      latency_ms: Date.now() - started,
      error: String(err?.message || err || 'probe failed'),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeCodeSandboxCommand(params: {
  apiKey: string;
  workspaceFiles: Map<string, string>;
  executable: string;
  args: string[];
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  mode: string;
}> {
  const fetchImpl = params.fetchFn ?? fetch;
  const apiKey = params.apiKey.trim();
  const baseUrl = (process.env.CODESANDBOX_API_BASE_URL || 'https://api.codesandbox.io').replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };

  let sandboxId: string | null = null;
  try {
    const createResp = await fetchImpl(`${baseUrl}/sandbox`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ template: 'universal', privacy: 'private', title: 'Gemini Minis Cloud Sandbox' }),
      signal: params.signal,
    });
    if (!createResp.ok) {
      const txt = await createResp.text().catch(() => '');
      return {
        ok: false,
        exit_code: -1,
        stdout: '',
        stderr: `CodeSandbox create failed (${createResp.status}): ${txt.slice(0, 300)}`,
        timed_out: false,
        mode: 'codesandbox',
      };
    }
    const created = (await createResp.json()) as any;
    sandboxId = String(created?.data?.id || created?.id || '');
    if (!sandboxId) {
      return {
        ok: false,
        exit_code: -1,
        stdout: '',
        stderr: 'CodeSandbox did not return a sandbox ID',
        timed_out: false,
        mode: 'codesandbox',
      };
    }

    const filesPayload: Record<string, { content: string }> = {};
    for (const [rel, content] of params.workspaceFiles.entries()) {
      filesPayload[rel] = { content };
    }

    const syncResp = await fetchImpl(`${baseUrl}/sandbox/${encodeURIComponent(sandboxId)}/fs/batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ files: filesPayload }),
      signal: params.signal,
    });
    if (!syncResp.ok) {
      const txt = await syncResp.text().catch(() => '');
      return {
        ok: false,
        exit_code: -1,
        stdout: '',
        stderr: `CodeSandbox file sync failed (${syncResp.status}): ${txt.slice(0, 300)}`,
        timed_out: false,
        mode: 'codesandbox',
      };
    }

    const cmdString = [params.executable, ...(params.args || [])]
      .map((part) => `'${String(part).replace(/'/g, "'\\''")}'`)
      .join(' ');
    const execResp = await fetchImpl(`${baseUrl}/sandbox/${encodeURIComponent(sandboxId)}/commands/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        command: cmdString,
        timeout_ms: Math.min(60_000, Math.max(1000, Math.floor(params.timeoutMs || 20_000))),
      }),
      signal: params.signal,
    });
    const rJson = (await execResp.json().catch(() => ({}))) as any;
    const exitCode = typeof rJson.exit_code === 'number' ? rJson.exit_code : execResp.ok ? 0 : -1;
    return {
      ok: exitCode === 0 && !rJson.timed_out,
      exit_code: exitCode,
      stdout: String(rJson.stdout || rJson.output || ''),
      stderr: String(rJson.stderr || ''),
      timed_out: Boolean(rJson.timed_out),
      mode: 'codesandbox',
    };
  } catch (err: any) {
    return {
      ok: false,
      exit_code: -1,
      stdout: '',
      stderr: String(err?.message || err || 'CodeSandbox execution error'),
      timed_out: false,
      mode: 'codesandbox',
    };
  } finally {
    if (sandboxId) {
      await fetchImpl(`${baseUrl}/sandbox/${encodeURIComponent(sandboxId)}/hibernate`, {
        method: 'POST',
        headers,
      }).catch(() => {});
    }
  }
}

export const DEFAULT_IMAGE_API_BASE_URL = 'https://img-gen-api-5r9w.onrender.com';
export const DEFAULT_IMAGE_MODEL = 'gemini-web-image';
export const DEFAULT_CLOUDFLARE_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
export const DEFAULT_IMAGE_TIMEOUT_MS = 150_000;

export interface ImageGenApiConfig {
  baseUrl: string;
  apiKey: string;
}

export interface CloudflareImageApiConfig {
  accountId: string;
  apiToken: string;
  model: string;
  workerUrl: string;
}

export interface ImageGenerationRequest {
  prompt: string;
  n?: number;
  model?: string;
  response_format?: 'b64_json' | 'url';
  provider?: 'cloudflare' | 'web' | 'mock';
}

export interface ImageGenerationDataItem {
  url: string | null;
  b64_json: string | null;
  revised_prompt: string | null;
}

export interface ImageGenerationResponse {
  created: number;
  model: string;
  provider: string;
  data: ImageGenerationDataItem[];
}

export class ImageGenApiError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ImageGenApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function resolveImageApiConfig(env: NodeJS.ProcessEnv = process.env): ImageGenApiConfig {
  const baseUrl = (env.IMAGE_API_BASE_URL || DEFAULT_IMAGE_API_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const apiKey = (env.IMAGE_API_KEY || '').trim();
  return { baseUrl, apiKey };
}

export function resolveCloudflareImageConfig(
  env: NodeJS.ProcessEnv = process.env,
): CloudflareImageApiConfig {
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = (env.CLOUDFLARE_API_TOKEN || '').trim();
  const model =
    (env.CLOUDFLARE_IMAGE_MODEL || DEFAULT_CLOUDFLARE_IMAGE_MODEL).trim() ||
    DEFAULT_CLOUDFLARE_IMAGE_MODEL;
  const workerUrl = (env.CLOUDFLARE_IMAGE_WORKER_URL || '').trim().replace(/\/+$/, '');
  return { accountId, apiToken, model, workerUrl };
}

export function isCloudflareImageConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = resolveCloudflareImageConfig(env);
  return Boolean(cfg.workerUrl || (cfg.accountId && cfg.apiToken));
}

function sanitizeImageErrorMessage(raw: string, baseUrl: string): string {
  let out = raw.trim();
  if (baseUrl) {
    out = out.split(baseUrl).join('image-service');
  }
  out = out.replace(/https?:\/\/img-gen-api[^\s"']*/gi, 'image-service');
  out = out.replace(/\bgk_[A-Za-z0-9_-]{8,}\b/g, '[redacted-key]');
  out = out.replace(/\b[0-9a-f]{32}\b/gi, '[redacted-account]');
  return out;
}

function parseUpstreamErrorPayload(rawText: string): { code?: string; message?: string } {
  try {
    const parsed = JSON.parse(rawText) as any;
    if (parsed?.error && typeof parsed.error === 'object') {
      return {
        code: typeof parsed.error.code === 'string' ? parsed.error.code : undefined,
        message: typeof parsed.error.message === 'string' ? parsed.error.message : undefined,
      };
    }
    if (typeof parsed?.error === 'string') {
      return { message: parsed.error };
    }
    if (typeof parsed?.message === 'string') {
      return { message: parsed.message };
    }
    if (typeof parsed?.detail === 'string') {
      return { message: parsed.detail };
    }
  } catch {
    // Non-JSON response body
  }
  return { message: rawText.trim() || undefined };
}

function createCombinedTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
  wasTimedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('Image generation request timed out'));
  }, Math.max(1000, timeoutMs));

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
    wasTimedOut: () => timedOut,
  };
}

function cleanBase64Payload(raw: string): string {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf(';base64,');
  if (idx !== -1) {
    return trimmed.slice(idx + ';base64,'.length).trim();
  }
  return trimmed;
}

export async function generateImagesViaCloudflare(
  req: { prompt: string; n: number; model?: string },
  opts: {
    fetchFn?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ImageGenerationResponse> {
  const cfg = resolveCloudflareImageConfig(opts.env);
  if (!cfg.workerUrl && (!cfg.accountId || !cfg.apiToken)) {
    throw new ImageGenApiError(
      503,
      'image_api_unconfigured',
      'Cloudflare Workers AI image credentials (CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN) are not configured.',
    );
  }

  const fetchImpl = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const requestedModel = (req.model || '').trim();
  const effectiveModel = requestedModel.startsWith('@cf/') ? requestedModel : cfg.model;
  const endpointUrl =
    cfg.workerUrl ||
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai/run/${effectiveModel}`;
  const isFluxSchnell = effectiveModel.includes('flux-1-schnell');

  const { signal, cleanup, wasTimedOut } = createCombinedTimeoutSignal(timeoutMs, opts.signal);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cfg.apiToken) {
      headers.Authorization = `Bearer ${cfg.apiToken}`;
    }

    const requestBody = isFluxSchnell
      ? { prompt: req.prompt, steps: 6 }
      : { prompt: req.prompt, width: 1024, height: 1024 };

    const tasks = Array.from({ length: req.n }, async () => {
      const resp = await fetchImpl(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        signal,
      });

      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        const parsed = parseUpstreamErrorPayload(errText);
        let cfMsg = parsed.message;
        try {
          const cfJson = JSON.parse(errText) as any;
          const firstErr = Array.isArray(cfJson?.errors) ? cfJson.errors[0] : null;
          if (firstErr?.message) {
            cfMsg = String(firstErr.message);
          }
        } catch {
          // Non-JSON Cloudflare error body
        }
        const cleaned = sanitizeImageErrorMessage(
          cfMsg || `Cloudflare Workers AI returned HTTP ${resp.status}`,
          endpointUrl,
        );
        if (resp.status === 401 || resp.status === 403) {
          throw new ImageGenApiError(
            502,
            'upstream_auth_error',
            'Cloudflare Workers AI rejected credentials. Check CLOUDFLARE_API_TOKEN permissions (Workers AI: Read/Edit).',
          );
        }
        if (resp.status === 400 || resp.status === 422) {
          throw new ImageGenApiError(422, 'invalid_request', cleaned);
        }
        throw new ImageGenApiError(502, 'upstream_error', cleaned);
      }

      if (ct.startsWith('image/') || ct === 'application/octet-stream') {
        const bytes = Buffer.from(await resp.arrayBuffer());
        if (bytes.length === 0) {
          throw new ImageGenApiError(502, 'upstream_error', 'Cloudflare Workers AI returned empty image bytes.');
        }
        return {
          url: null,
          b64_json: bytes.toString('base64'),
          revised_prompt: null,
        } satisfies ImageGenerationDataItem;
      }

      const jsonBody = (await resp.json()) as any;
      if (jsonBody?.success === false) {
        const firstErr = Array.isArray(jsonBody?.errors) ? jsonBody.errors[0] : null;
        const msg = sanitizeImageErrorMessage(
          String(firstErr?.message || jsonBody?.error || 'Cloudflare Workers AI generation failed'),
          endpointUrl,
        );
        throw new ImageGenApiError(502, 'upstream_error', msg);
      }
      const rawB64 =
        (typeof jsonBody?.result?.image === 'string' && jsonBody.result.image) ||
        (typeof jsonBody?.image === 'string' && jsonBody.image) ||
        (typeof jsonBody?.data?.[0]?.b64_json === 'string' && jsonBody.data[0].b64_json) ||
        '';
      const cleanedB64 = cleanBase64Payload(rawB64);
      if (!cleanedB64) {
        throw new ImageGenApiError(502, 'upstream_error', 'Cloudflare Workers AI returned empty image payload.');
      }
      return {
        url: null,
        b64_json: cleanedB64,
        revised_prompt: null,
      } satisfies ImageGenerationDataItem;
    });

    const data = await Promise.all(tasks);
    return {
      created: Math.floor(Date.now() / 1000),
      model: effectiveModel,
      provider: 'cloudflare-flux',
      data,
    };
  } catch (err: any) {
    if (err instanceof ImageGenApiError) {
      throw err;
    }
    if (wasTimedOut()) {
      throw new ImageGenApiError(
        504,
        'upstream_timeout',
        'Cloudflare Workers AI image generation timed out. Please try again.',
      );
    }
    if (opts.signal?.aborted) {
      throw new ImageGenApiError(499, 'request_aborted', 'Image generation request was canceled.');
    }
    throw new ImageGenApiError(
      502,
      'upstream_error',
      sanitizeImageErrorMessage(`Cloudflare Workers AI unreachable: ${err?.message || err}`, endpointUrl),
    );
  } finally {
    cleanup();
  }
}

export async function generateImagesViaApi(
  req: ImageGenerationRequest,
  opts: {
    fetchFn?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ImageGenerationResponse> {
  const prompt = (req.prompt || '').trim();
  if (!prompt || prompt.length > 8000) {
    throw new ImageGenApiError(422, 'invalid_request', 'Prompt must be between 1 and 8000 characters.');
  }

  const rawN = req.n ?? 1;
  if (!Number.isInteger(rawN) || rawN < 1 || rawN > 4) {
    throw new ImageGenApiError(422, 'invalid_request', 'Image count n must be an integer between 1 and 4.');
  }

  const requestedModel = (req.model || '').trim();
  const cfConfigured = isCloudflareImageConfigured(opts.env);
  const { baseUrl, apiKey } = resolveImageApiConfig(opts.env);
  const preferCloudflare =
    req.provider === 'cloudflare' ||
    (req.provider !== 'mock' &&
      req.provider !== 'web' &&
      cfConfigured &&
      (!requestedModel ||
        requestedModel.startsWith('@cf/') ||
        requestedModel === 'cloudflare-flux-1-schnell' ||
        requestedModel === DEFAULT_IMAGE_MODEL));

  if (req.provider === 'cloudflare' || preferCloudflare) {
    try {
      return await generateImagesViaCloudflare(
        { prompt, n: rawN, model: requestedModel },
        opts,
      );
    } catch (cfErr: any) {
      if (
        req.provider === 'cloudflare' ||
        cfErr?.statusCode === 499 ||
        cfErr?.statusCode === 422 ||
        !apiKey
      ) {
        throw cfErr;
      }
      // Fall through cleanly to gemini-web-image if configured and Cloudflare failed transiently
    }
  }

  if (!apiKey) {
    throw new ImageGenApiError(
      503,
      'image_api_unconfigured',
      'Neither CLOUDFLARE_API_TOKEN nor IMAGE_API_KEY is configured on cloud proxy.',
    );
  }

  const fetchImpl = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const responseFormat = req.response_format ?? 'b64_json';
  const model = requestedModel && !requestedModel.startsWith('@cf/') ? requestedModel : DEFAULT_IMAGE_MODEL;

  const payload: Record<string, unknown> = {
    prompt,
    n: rawN,
    response_format: responseFormat,
    model,
  };
  if (req.provider === 'web' || req.provider === 'mock') {
    payload.provider = req.provider;
  }

  const { signal, cleanup, wasTimedOut } = createCombinedTimeoutSignal(timeoutMs, opts.signal);
  let resp: Response;
  try {
    resp = await fetchImpl(`${baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err: any) {
    cleanup();
    if (wasTimedOut()) {
      throw new ImageGenApiError(
        504,
        'upstream_timeout',
        'Image generation timed out waiting for render. Please try again.',
      );
    }
    if (opts.signal?.aborted) {
      throw new ImageGenApiError(499, 'request_aborted', 'Image generation request was canceled.');
    }
    throw new ImageGenApiError(
      502,
      'upstream_error',
      sanitizeImageErrorMessage(`Image service unreachable: ${err?.message || err}`, baseUrl),
    );
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    cleanup();
    const parsed = parseUpstreamErrorPayload(errText);
    const cleanedMsg = sanitizeImageErrorMessage(
      parsed.message || `Image service returned HTTP ${resp.status}`,
      baseUrl,
    );

    if (resp.status === 401 || resp.status === 403) {
      throw new ImageGenApiError(
        502,
        'upstream_auth_error',
        'Image service authentication failed. Verify IMAGE_API_KEY on cloud server.',
      );
    }
    if (resp.status === 400 || resp.status === 422) {
      throw new ImageGenApiError(422, parsed.code || 'invalid_request', cleanedMsg);
    }
    if (resp.status === 502 || resp.status === 503 || resp.status === 504) {
      throw new ImageGenApiError(
        502,
        parsed.code || 'upstream_error',
        cleanedMsg || 'All configured image generation accounts failed or hit rate limits after failover.',
      );
    }
    throw new ImageGenApiError(
      resp.status >= 400 && resp.status < 600 ? resp.status : 502,
      parsed.code || 'http_error',
      cleanedMsg,
    );
  }

  let jsonResp: any;
  try {
    jsonResp = await resp.json();
  } catch (err: any) {
    cleanup();
    throw new ImageGenApiError(
      502,
      'upstream_error',
      `Image service returned invalid JSON response: ${err?.message || err}`,
    );
  }

  const rawData = Array.isArray(jsonResp?.data) ? jsonResp.data : [];
  if (rawData.length === 0) {
    cleanup();
    throw new ImageGenApiError(502, 'upstream_error', 'Image service returned an empty image list.');
  }

  const normalizedItems: ImageGenerationDataItem[] = [];
  for (const item of rawData) {
    if (!item || typeof item !== 'object') continue;
    let b64 = typeof item.b64_json === 'string' && item.b64_json.trim() ? item.b64_json.trim() : null;
    const rawUrl = typeof item.url === 'string' && item.url.trim() ? item.url.trim() : null;
    const revisedPrompt =
      typeof item.revised_prompt === 'string' && item.revised_prompt.trim()
        ? item.revised_prompt.trim()
        : null;

    if (!b64 && rawUrl && responseFormat === 'b64_json') {
      // Fallback: download immediately if upstream returned a relative/absolute URL
      const targetUrl = rawUrl.startsWith('/') ? `${baseUrl}${rawUrl}` : rawUrl;
      if (/^https?:\/\//i.test(targetUrl)) {
        try {
          let sameOrigin = false;
          try {
            sameOrigin = new URL(targetUrl).origin === new URL(baseUrl).origin;
          } catch {
            sameOrigin = false;
          }
          const dlResp = await fetchImpl(targetUrl, {
            method: 'GET',
            ...(sameOrigin && apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
            signal,
          });
          if (dlResp.ok) {
            const bytes = Buffer.from(await dlResp.arrayBuffer());
            if (bytes.length > 0) {
              b64 = bytes.toString('base64');
            }
          }
        } catch {
          // Preserve rawUrl fallback if download fails
        }
      }
    }

    normalizedItems.push({
      url: rawUrl,
      b64_json: b64,
      revised_prompt: revisedPrompt,
    });
  }

  cleanup();

  if (normalizedItems.length === 0 || normalizedItems.every((i) => !i.b64_json && !i.url)) {
    throw new ImageGenApiError(502, 'upstream_error', 'Image service did not include image bytes or URLs.');
  }

  return {
    created: typeof jsonResp?.created === 'number' ? jsonResp.created : Math.floor(Date.now() / 1000),
    model: typeof jsonResp?.model === 'string' && jsonResp.model.trim() ? jsonResp.model.trim() : model,
    provider:
      typeof jsonResp?.provider === 'string' && jsonResp.provider.trim()
        ? jsonResp.provider.trim()
        : 'gemini-web',
    data: normalizedItems,
  };
}

export async function fetchImageApiModels(
  opts: { fetchFn?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<Array<{ id: string; object?: string }>> {
  const { baseUrl, apiKey } = resolveImageApiConfig(opts.env);
  if (!apiKey) {
    throw new ImageGenApiError(503, 'image_api_unconfigured', 'IMAGE_API_KEY is not configured.');
  }
  const fetchImpl = opts.fetchFn ?? fetch;
  const { signal, cleanup } = createCombinedTimeoutSignal(opts.timeoutMs ?? 20_000);
  try {
    const resp = await fetchImpl(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!resp.ok) {
      throw new ImageGenApiError(resp.status === 401 ? 502 : resp.status, 'upstream_error', `HTTP ${resp.status}`);
    }
    const body = (await resp.json()) as any;
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    return rows
      .filter((r: any) => r && typeof r.id === 'string')
      .map((r: any) => ({ id: String(r.id), object: typeof r.object === 'string' ? r.object : 'model' }));
  } finally {
    cleanup();
  }
}

export async function fetchImageApiHealth(
  opts: { fetchFn?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const { baseUrl } = resolveImageApiConfig(opts.env);
  const fetchImpl = opts.fetchFn ?? fetch;
  const { signal, cleanup } = createCombinedTimeoutSignal(opts.timeoutMs ?? 20_000);
  try {
    const resp = await fetchImpl(`${baseUrl}/health`, { method: 'GET', signal });
    if (!resp.ok) {
      throw new ImageGenApiError(502, 'upstream_error', `Health probe HTTP ${resp.status}`);
    }
    return (await resp.json()) as Record<string, unknown>;
  } finally {
    cleanup();
  }
}

export const WORKER_SIG_HEADER = 'x-worker-signature';
export const WORKER_TS_HEADER = 'x-worker-timestamp';
export const WORKER_SIG_WINDOW_SEC = 120;

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256HexWeb(raw: string | Uint8Array | null = ''): Promise<string> {
  const bytes =
    typeof raw === 'string'
      ? enc.encode(raw)
      : raw instanceof Uint8Array
        ? raw
        : new Uint8Array(0);
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return toHex(digest);
}

export async function hmacSha256HexWeb(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message) as BufferSource);
  return toHex(sig);
}

export function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length || aHex.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < aHex.length; i++) {
    diff |= aHex.charCodeAt(i) ^ bHex.charCodeAt(i);
  }
  return diff === 0;
}

export async function signWorkerRequestWeb(
  secret: string,
  method: string,
  pathAndQuery: string,
  rawBody = '',
  timestampSec = Math.floor(Date.now() / 1000),
): Promise<Record<string, string>> {
  const ts = String(timestampSec);
  const bodyHash = await sha256HexWeb(rawBody);
  const canonical = [method.toUpperCase(), pathAndQuery, ts, bodyHash].join('\n');
  const sig = await hmacSha256HexWeb(secret, canonical);
  return {
    [WORKER_TS_HEADER]: ts,
    [WORKER_SIG_HEADER]: sig,
  };
}

export async function verifyWorkerRequestSignatureWeb(params: {
  secret: string;
  method: string;
  pathAndQuery: string;
  rawBody?: string | null;
  timestampHeader?: string | null;
  signatureHeader?: string | null;
  nowMs?: number;
}): Promise<{ valid: boolean; reason?: string }> {
  const secret = (params.secret || '').trim();
  if (!secret) return { valid: false, reason: 'worker_secret_not_configured' };
  const tsStr = String(params.timestampHeader || '').trim();
  const sigStr = String(params.signatureHeader || '').trim().toLowerCase();
  if (!tsStr || !sigStr) return { valid: false, reason: 'missing_worker_signature_headers' };
  if (!/^\d+$/.test(tsStr)) return { valid: false, reason: 'invalid_worker_timestamp' };
  const tsSec = Number(tsStr);
  if (!Number.isSafeInteger(tsSec) || tsSec <= 0) return { valid: false, reason: 'invalid_worker_timestamp' };
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsSec) > WORKER_SIG_WINDOW_SEC) {
    return { valid: false, reason: 'worker_timestamp_expired' };
  }
  if (!/^[a-f0-9]{64}$/.test(sigStr)) {
    return { valid: false, reason: 'malformed_worker_signature' };
  }
  const bodyHash = await sha256HexWeb(params.rawBody ?? '');
  const canonical = [params.method.toUpperCase(), params.pathAndQuery, tsStr, bodyHash].join('\n');
  const expectedSig = await hmacSha256HexWeb(secret, canonical);
  if (!timingSafeEqualHex(sigStr, expectedSig)) {
    return { valid: false, reason: 'worker_signature_mismatch' };
  }
  return { valid: true };
}

import crypto from 'node:crypto';
import type { DbAdapter } from './db.js';

export const OFFICIAL_CLIENT_HEADER_RE =
  /^gemini-bots-(desktop|runtime|android)\/\d+\.\d+\.\d+(?:[-.+a-zA-Z0-9]+)?$/;

export const PROOF_TIMESTAMP_WINDOW_SEC = 120;
export const NONCE_REPLAY_TTL_MS = 180_000;

export class ClientProofError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class NonceReplayGuard {
  private readonly seen = new Map<string, number>();

  checkAndRemember(key: string, nowMs = Date.now()): boolean {
    if (this.seen.size > 10_000) {
      for (const [k, exp] of this.seen.entries()) {
        if (exp <= nowMs) {
          this.seen.delete(k);
        }
      }
    }
    const existingExp = this.seen.get(key);
    if (existingExp !== undefined && existingExp > nowMs) {
      return false;
    }
    this.seen.set(key, nowMs + NONCE_REPLAY_TTL_MS);
    return true;
  }
}

function getProofMasterKey(): Buffer {
  const raw =
    process.env.CLIENT_PROOF_MASTER_KEY?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    'dev-local-jwt-secret-change-in-render';
  return crypto.createHash('sha256').update(`device-proof:${raw}`).digest();
}

export function encryptDeviceSecret(plaintext: string): string {
  const key = getProofMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptDeviceSecret(ciphertext: string): string {
  const parts = String(ciphertext || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted device secret format');
  }
  const key = getProofMasterKey();
  const iv = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const data = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function isOfficialClientHeader(headerVal: string): boolean {
  return OFFICIAL_CLIENT_HEADER_RE.test(headerVal.trim());
}

export function parseClientHeader(raw?: string | null): {
  clientApp: string;
  clientVersion: string;
  header: string;
} {
  const trimmed = (raw || '').trim();
  if (trimmed && OFFICIAL_CLIENT_HEADER_RE.test(trimmed)) {
    const [appName, version] = trimmed.split('/');
    return {
      clientApp: appName || 'gemini-bots-desktop',
      clientVersion: version || '1.0.8',
      header: trimmed,
    };
  }
  return {
    clientApp: 'gemini-bots-desktop',
    clientVersion: '1.0.8',
    header: 'gemini-bots-desktop/1.0.8',
  };
}

export function sha256BodyHex(body?: string | Buffer | null): string {
  const buf = Buffer.isBuffer(body)
    ? body
    : typeof body === 'string'
      ? Buffer.from(body, 'utf8')
      : Buffer.alloc(0);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function computeClientProofSignature(params: {
  secret: string;
  method: string;
  path: string;
  timestamp: string | number;
  nonce: string;
  bodySha256: string;
  clientHeader: string;
  deviceId: string;
}): string {
  const canonical = [
    params.method.toUpperCase(),
    params.path,
    String(params.timestamp),
    params.nonce,
    params.bodySha256,
    params.clientHeader,
    params.deviceId,
  ].join('\n');
  return crypto.createHmac('sha256', params.secret).update(canonical, 'utf8').digest('hex');
}

export function buildSignedProofHeaders(params: {
  accessToken: string;
  deviceId: string;
  secret: string;
  method: string;
  path: string;
  body?: string | Buffer | Record<string, unknown> | null;
  clientHeader?: string;
  timestampSec?: number;
  nonce?: string;
}): Record<string, string> {
  const clientHeader = params.clientHeader || 'gemini-bots-desktop/1.0.8';
  const ts = String(params.timestampSec ?? Math.floor(Date.now() / 1000));
  const nonce = params.nonce || crypto.randomBytes(12).toString('hex');
  const rawBody =
    params.body === undefined || params.body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(params.body)
        ? params.body
        : typeof params.body === 'string'
          ? Buffer.from(params.body, 'utf8')
          : Buffer.from(JSON.stringify(params.body), 'utf8');
  const bodySha256 = sha256BodyHex(rawBody);
  const proof = computeClientProofSignature({
    secret: params.secret,
    method: params.method,
    path: params.path,
    timestamp: ts,
    nonce,
    bodySha256,
    clientHeader,
    deviceId: params.deviceId,
  });
  return {
    authorization: `Bearer ${params.accessToken}`,
    'x-studio-client': clientHeader,
    'x-studio-device': params.deviceId,
    'x-studio-timestamp': ts,
    'x-studio-nonce': nonce,
    'x-studio-proof': proof,
  };
}

export interface IssuedDeviceProof {
  device_id: string;
  client_binding_secret: string;
  client_app: string;
  client_version: string;
}

export async function issueDeviceProof(
  db: DbAdapter,
  input: {
    userId: string;
    deviceId?: string;
    clientApp?: string | null;
    clientVersion?: string | null;
    fingerprintHash?: string | null;
  },
): Promise<IssuedDeviceProof> {
  const deviceId = input.deviceId?.trim() || `dev_${crypto.randomUUID()}`;
  const secret = `cbs_${crypto.randomBytes(32).toString('hex')}`;
  const encrypted = encryptDeviceSecret(secret);
  const clientApp = input.clientApp?.trim() || 'gemini-bots-desktop';
  const clientVersion = input.clientVersion?.trim() || '1.0.8';
  const fingerprintHash = input.fingerprintHash?.trim() || null;

  await db.query(
    `INSERT INTO device_proof_keys(device_id, user_id, secret_ciphertext, client_app, client_version, fingerprint_hash, revoked_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, NOW())
     ON CONFLICT(device_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       secret_ciphertext = EXCLUDED.secret_ciphertext,
       client_app = EXCLUDED.client_app,
       client_version = EXCLUDED.client_version,
       fingerprint_hash = EXCLUDED.fingerprint_hash,
       revoked_at = NULL,
       last_seen_at = NOW()`,
    [deviceId, input.userId, encrypted, clientApp, clientVersion, fingerprintHash],
  );

  return {
    device_id: deviceId,
    client_binding_secret: secret,
    client_app: clientApp,
    client_version: clientVersion,
  };
}

export function isClientProofRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLOUD_REQUIRE_CLIENT_PROOF?.trim().toLowerCase() !== 'false';
}

export async function verifyClientProofRequest(params: {
  db: DbAdapter;
  req: any;
  userId: string;
  tokenDeviceId?: string;
  nonceGuard: NonceReplayGuard;
  nowMs?: number;
}): Promise<{ deviceId: string; clientApp: string }> {
  const { db, req, userId, tokenDeviceId, nonceGuard } = params;
  const nowMs = params.nowMs ?? Date.now();
  const headers = (req.headers || {}) as Record<string, string | string[] | undefined>;
  const getHeader = (name: string): string => {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return String(val[0] || '').trim();
    return typeof val === 'string' ? val.trim() : '';
  };

  const clientHeader = getHeader('x-studio-client');
  const deviceId = getHeader('x-studio-device');
  const timestampStr = getHeader('x-studio-timestamp');
  const nonce = getHeader('x-studio-nonce');
  const proofHex = getHeader('x-studio-proof').toLowerCase();

  if (!clientHeader || !isOfficialClientHeader(clientHeader)) {
    throw new ClientProofError(
      403,
      'unauthorized_client_app',
      'Official Gemini Bots Studio client attestation header is required.',
    );
  }
  if (!deviceId || !timestampStr || !nonce || !proofHex) {
    throw new ClientProofError(
      403,
      'client_proof_missing',
      'Client device proof headers are missing. Please update or re-sign in with Gemini Bots Studio.',
    );
  }
  if (nonce.length < 8 || nonce.length > 128) {
    throw new ClientProofError(403, 'client_proof_invalid', 'Invalid client proof nonce.');
  }

  const tsNum = Number(timestampStr);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > PROOF_TIMESTAMP_WINDOW_SEC) {
    throw new ClientProofError(
      403,
      'client_proof_expired',
      'Client request timestamp expired or skewed beyond allowed window.',
    );
  }

  if (tokenDeviceId && tokenDeviceId !== deviceId) {
    throw new ClientProofError(
      403,
      'client_proof_device_mismatch',
      'Access token device binding does not match request device.',
    );
  }

  const devRes = await db.query<{
    user_id: string;
    secret_ciphertext: string;
    revoked_at: string | Date | null;
    client_app: string;
  }>(
    `SELECT user_id, secret_ciphertext, revoked_at, client_app
     FROM device_proof_keys
     WHERE device_id = $1
     LIMIT 1`,
    [deviceId],
  );
  if (devRes.rows.length === 0) {
    throw new ClientProofError(
      403,
      'client_proof_unknown_device',
      'Unknown device proof key. Please sign in again from Gemini Bots Studio.',
    );
  }
  const row = devRes.rows[0];
  if (row.user_id !== userId) {
    throw new ClientProofError(
      403,
      'client_proof_device_mismatch',
      'Device key does not belong to authenticated account.',
    );
  }
  if (row.revoked_at) {
    throw new ClientProofError(
      403,
      'client_proof_revoked',
      'Device session has been revoked. Please sign in again.',
    );
  }

  let secret = '';
  try {
    secret = decryptDeviceSecret(row.secret_ciphertext);
  } catch {
    throw new ClientProofError(403, 'client_proof_invalid', 'Stored device key is corrupted.');
  }

  const rawBody: Buffer | undefined = (req as any).rawBody;
  const fallbackBodyStr =
    rawBody !== undefined
      ? undefined
      : typeof req.body === 'string'
        ? req.body
        : req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0
          ? JSON.stringify(req.body)
          : '';
  const bodySha256 = rawBody !== undefined ? sha256BodyHex(rawBody) : sha256BodyHex(fallbackBodyStr);

  const reqPath = typeof req.url === 'string' ? req.url : '/';
  const expectedHex = computeClientProofSignature({
    secret,
    method: String(req.method || 'GET'),
    path: reqPath,
    timestamp: timestampStr,
    nonce,
    bodySha256,
    clientHeader,
    deviceId,
  }).toLowerCase();

  const providedBuf = Buffer.from(proofHex, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new ClientProofError(
      403,
      'client_proof_invalid',
      'Cryptographic client proof verification failed.',
    );
  }

  const replayOk = nonceGuard.checkAndRemember(`${deviceId}:${nonce}`, nowMs);
  if (!replayOk) {
    throw new ClientProofError(403, 'client_proof_replay', 'Duplicate request nonce rejected.');
  }

  void db
    .query('UPDATE device_proof_keys SET last_seen_at = NOW(), client_app = $2 WHERE device_id = $1', [
      deviceId,
      parseClientHeader(clientHeader).clientApp,
    ])
    .catch(() => {});

  return { deviceId, clientApp: clientHeader };
}

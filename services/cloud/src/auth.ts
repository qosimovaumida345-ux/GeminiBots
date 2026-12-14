import crypto from 'node:crypto';
import type { DbAdapter } from './db.js';
import { issueDeviceProof } from './clientProof.js';

function getJwtSecret(): string {
  return process.env.JWT_SECRET || 'dev-local-jwt-secret-change-in-render';
}

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

export function signAccessToken(
  userId: string,
  email: string,
  ttlSeconds = 900,
  deviceId?: string,
): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadObj: Record<string, unknown> = {
    sub: userId,
    email,
    aud: 'gemini-minis-cloud',
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  if (deviceId) {
    payloadObj.did = deviceId;
  }
  const payload = b64url(JSON.stringify(payloadObj));
  const sig = crypto
    .createHmac('sha256', getJwtSecret())
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyAccessToken(token: string): { sub: string; email: string; did?: string } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  if (!h || !p || !s) return null;
  const expected = crypto.createHmac('sha256', getJwtSecret()).update(`${h}.${p}`).digest('base64url');
  const sigBuf = Buffer.from(s);
  const expectedBuf = Buffer.from(expected);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.exp !== 'number' ||
      typeof decoded.sub !== 'string' ||
      decoded.sub.length === 0 ||
      typeof decoded.email !== 'string' ||
      decoded.email.length === 0
    ) {
      return null;
    }
    if (decoded.aud !== undefined && decoded.aud !== 'gemini-minis-cloud') {
      return null;
    }
    if (decoded.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      sub: decoded.sub,
      email: decoded.email,
      ...(typeof decoded.did === 'string' && decoded.did ? { did: decoded.did } : {}),
    };
  } catch {
    return null;
  }
}

export function isAdminEmail(email: string): boolean {
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalized) return false;
  const rawAdmins = process.env.ADMIN_EMAILS?.trim() || 'qosimovaumida345@gmail.com';
  const adminSet = new Set(
    rawAdmins
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  return adminSet.has(normalized);
}

export interface GoogleTokenInput {
  id_token?: string;
  access_token?: string;
}

export interface VerifiedGoogleIdentity {
  email: string;
  name: string;
}

export async function verifyGoogleToken(
  input: GoogleTokenInput,
  fetchFn: typeof fetch = fetch,
): Promise<VerifiedGoogleIdentity> {
  const idToken = input.id_token?.trim();
  const accessToken = input.access_token?.trim();

  if (idToken) {
    const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`;
    const resp = await fetchFn(url, { method: 'GET' });
    if (!resp.ok) {
      throw new Error(`Invalid Google id_token (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid Google tokeninfo response');
    }
    const verified = data.email_verified === true || data.email_verified === 'true';
    if (!verified) {
      throw new Error('Google email is not verified');
    }
    const expectedClientId = process.env.GOOGLE_CLIENT_ID?.trim();
    if (expectedClientId && data.aud !== expectedClientId) {
      throw new Error('Google id_token audience mismatch');
    }
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) {
      throw new Error('Google id_token missing email');
    }
    const name =
      typeof data.name === 'string' && data.name.trim().length > 0
        ? data.name.trim()
        : email.split('@')[0];
    return { email, name };
  }

  if (accessToken) {
    const resp = await fetchFn('https://openidconnect.googleapis.com/v1/userinfo', {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) {
      throw new Error(`Invalid Google access_token (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid Google userinfo response');
    }
    const verified = data.email_verified === true || data.email_verified === 'true';
    if (!verified) {
      throw new Error('Google email is not verified');
    }
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) {
      throw new Error('Google userinfo missing email');
    }
    const name =
      typeof data.name === 'string' && data.name.trim().length > 0
        ? data.name.trim()
        : email.split('@')[0];
    return { email, name };
  }

  throw new Error('Google id_token or access_token is required');
}

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function computePkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function isAllowedPkceRedirectUri(raw: string): boolean {
  const val = String(raw || '').trim();
  if (!val || val.length > 512) return false;
  try {
    const u = new URL(val);
    if (u.protocol === 'gemini-bots:' || u.protocol === 'gemini-minis:' || u.protocol === 'app:') {
      return true;
    }
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    if (
      u.protocol === 'https:' &&
      (u.hostname === 'geminiminis.app' ||
        u.hostname === 'www.geminiminis.app' ||
        u.hostname === 'qosimovaumida.github.io')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function createPkceCode(
  db: DbAdapter,
  userId: string,
  codeChallenge: string,
  redirectUri: string,
): Promise<string> {
  if (!isAllowedPkceRedirectUri(redirectUri)) {
    throw new Error('Disallowed PKCE redirect_uri');
  }
  const code = `pkce_${crypto.randomBytes(16).toString('hex')}`;
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await db.query(
    'INSERT INTO pkce_codes(code, user_id, code_challenge, redirect_uri, expires_at) VALUES ($1,$2,$3,$4,$5)',
    [code, userId, codeChallenge, redirectUri, expiresAt],
  );
  return code;
}

export async function exchangePkceCode(
  db: DbAdapter,
  code: string,
  codeVerifier: string,
  deviceName: string,
  clientMeta?: { clientApp?: string; clientVersion?: string; fingerprintHash?: string },
): Promise<{
  access_token: string;
  refresh_token: string;
  expires_in: number;
  device_id: string;
  client_binding_secret: string;
}> {
  const res = await db.query<{
    user_id: string;
    code_challenge: string;
    expires_at: string;
  }>('SELECT user_id, code_challenge, expires_at FROM pkce_codes WHERE code = $1', [code]);
  if (res.rows.length === 0) throw new Error('PKCE code not found');
  const row = res.rows[0];
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw new Error('PKCE code expired');
  }
  if (computePkceChallenge(codeVerifier) !== row.code_challenge) {
    throw new Error('PKCE code_verifier mismatch');
  }

  await db.query('DELETE FROM pkce_codes WHERE code = $1', [code]);

  const uRes = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [row.user_id]);
  const email = uRes.rows[0]?.email || 'user@local';

  const deviceId = `dev_${crypto.randomUUID()}`;
  const refresh = `rt_${crypto.randomBytes(24).toString('hex')}`;
  await db.query(
    'INSERT INTO devices(id, user_id, device_name, refresh_token_hash) VALUES ($1,$2,$3,$4)',
    [deviceId, row.user_id, deviceName, sha256Hex(refresh)],
  );
  const proof = await issueDeviceProof(db, {
    userId: row.user_id,
    deviceId,
    clientApp: clientMeta?.clientApp,
    clientVersion: clientMeta?.clientVersion,
    fingerprintHash: clientMeta?.fingerprintHash,
  });

  return {
    access_token: signAccessToken(row.user_id, email, 900, deviceId),
    refresh_token: refresh,
    expires_in: 900,
    device_id: proof.device_id,
    client_binding_secret: proof.client_binding_secret,
  };
}

export async function rotateRefreshToken(
  db: DbAdapter,
  refreshToken: string,
  clientMeta?: { clientApp?: string; clientVersion?: string; fingerprintHash?: string },
): Promise<{
  access_token: string;
  refresh_token: string;
  expires_in: number;
  device_id: string;
  client_binding_secret: string;
}> {
  const hash = sha256Hex(refreshToken);
  const res = await db.query<{ id: string; user_id: string; revoked_at: string | null }>(
    'SELECT id, user_id, revoked_at FROM devices WHERE refresh_token_hash = $1',
    [hash],
  );
  if (res.rows.length === 0 || res.rows[0].revoked_at) {
    throw new Error('Refresh token is invalid or revoked');
  }
  const dev = res.rows[0];
  const uRes = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [dev.user_id]);
  const nextRefresh = `rt_${crypto.randomBytes(24).toString('hex')}`;
  await db.query('UPDATE devices SET refresh_token_hash = $2 WHERE id = $1', [dev.id, sha256Hex(nextRefresh)]);
  const proof = await issueDeviceProof(db, {
    userId: dev.user_id,
    deviceId: dev.id,
    clientApp: clientMeta?.clientApp,
    clientVersion: clientMeta?.clientVersion,
    fingerprintHash: clientMeta?.fingerprintHash,
  });
  return {
    access_token: signAccessToken(dev.user_id, uRes.rows[0].email, 900, dev.id),
    refresh_token: nextRefresh,
    expires_in: 900,
    device_id: proof.device_id,
    client_binding_secret: proof.client_binding_secret,
  };
}

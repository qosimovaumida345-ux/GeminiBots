import crypto from 'node:crypto';
import type { DbAdapter } from './db.js';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-local-jwt-secret-change-in-render';

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

export function signAccessToken(userId: string, email: string, ttlSeconds = 900): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: userId,
      email,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    }),
  );
  const sig = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyAccessToken(token: string): { sub: string; email: string } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url');
  if (s.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected))) {
    return null;
  }
  const decoded = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  if (!decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return { sub: decoded.sub, email: decoded.email };
}

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function computePkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export async function createPkceCode(
  db: DbAdapter,
  userId: string,
  codeChallenge: string,
  redirectUri: string,
): Promise<string> {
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
): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const res = await db.query<{
    user_id: string;
    code_challenge: string;
    expires_at: string;
  }>('SELECT user_id, code_challenge, expires_at FROM pkce_codes WHERE code = $1', [code]);
  if (res.rows.length === 0) throw new Error('PKCE kodi topilmadi');
  const row = res.rows[0];
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw new Error('PKCE kodi muddati tugagan');
  }
  if (computePkceChallenge(codeVerifier) !== row.code_challenge) {
    throw new Error('PKCE code_verifier mos kelmadi');
  }

  await db.query('DELETE FROM pkce_codes WHERE code = $1', [code]);

  const uRes = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [row.user_id]);
  const email = uRes.rows[0]?.email || 'user@local';

  const refresh = `rt_${crypto.randomBytes(24).toString('hex')}`;
  await db.query(
    'INSERT INTO devices(id, user_id, device_name, refresh_token_hash) VALUES ($1,$2,$3,$4)',
    [`dev_${crypto.randomUUID()}`, row.user_id, deviceName, sha256Hex(refresh)],
  );

  return {
    access_token: signAccessToken(row.user_id, email, 900),
    refresh_token: refresh,
    expires_in: 900,
  };
}

export async function rotateRefreshToken(
  db: DbAdapter,
  refreshToken: string,
): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const hash = sha256Hex(refreshToken);
  const res = await db.query<{ id: string; user_id: string; revoked_at: string | null }>(
    'SELECT id, user_id, revoked_at FROM devices WHERE refresh_token_hash = $1',
    [hash],
  );
  if (res.rows.length === 0 || res.rows[0].revoked_at) {
    throw new Error('Refresh token yaroqsiz yoki bekor qilingan');
  }
  const dev = res.rows[0];
  const uRes = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [dev.user_id]);
  const nextRefresh = `rt_${crypto.randomBytes(24).toString('hex')}`;
  await db.query('UPDATE devices SET refresh_token_hash = $2 WHERE id = $1', [dev.id, sha256Hex(nextRefresh)]);
  return {
    access_token: signAccessToken(dev.user_id, uRes.rows[0].email, 900),
    refresh_token: nextRefresh,
    expires_in: 900,
  };
}

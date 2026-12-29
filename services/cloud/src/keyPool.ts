export interface KeyPoolState {
  cooldownUntilMs: number;
  failCount: number;
  lastStatus: number | null;
}

export interface KeyPoolStats {
  total_keys: number;
  healthy_keys: number;
  cooling_keys: number;
}

const DEFAULT_429_COOLDOWN_MS = 12_000;
const MIN_429_COOLDOWN_MS = 1_000;
const MAX_429_COOLDOWN_MS = 10 * 60_000;
const AUTH_COOLDOWN_MS = 15 * 60_000;
const SERVER_ERROR_COOLDOWN_MS = 10_000;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripSurroundingQuotes(raw: string): string {
  let s = raw.trim();
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function parseRetryAfterHeaderMs(
  header: string | null | undefined,
  maxCapMs = MAX_429_COOLDOWN_MS,
  nowMs = Date.now(),
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxCapMs, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxCapMs, Math.max(0, dateMs - nowMs));
  }
  return null;
}

export function parseResetDurationMs(
  raw: string | null | undefined,
  nowMs = Date.now(),
  maxCapMs = MAX_429_COOLDOWN_MS,
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value < 0) return null;
    const ms =
      value > 1e12
        ? value - nowMs
        : value > 1e9
          ? value * 1000 - nowMs
          : value * 1000;
    return Math.min(maxCapMs, Math.max(0, Math.round(ms)));
  }
  const unitRe = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let totalMs = 0;
  let matchedAny = false;
  let consumed = '';
  for (const match of trimmed.matchAll(unitRe)) {
    matchedAny = true;
    consumed += match[0];
    const n = Number(match[1]);
    if (!Number.isFinite(n)) continue;
    const u = match[2];
    if (u === 'ms') totalMs += n;
    else if (u === 's') totalMs += n * 1000;
    else if (u === 'm') totalMs += n * 60_000;
    else if (u === 'h') totalMs += n * 3_600_000;
  }
  if (!matchedAny || consumed !== trimmed.replace(/\s+/g, '')) return null;
  return Math.min(maxCapMs, Math.max(0, Math.round(totalMs)));
}

export function parseRateLimitDelayMs(
  headers: Headers,
  nowMs = Date.now(),
  maxCapMs = 120_000,
): number | null {
  const retryAfter = parseRetryAfterHeaderMs(headers.get('retry-after'), maxCapMs, nowMs);
  const resetReq = parseResetDurationMs(
    headers.get('x-ratelimit-reset-requests') ?? headers.get('ratelimit-reset'),
    nowMs,
    maxCapMs,
  );
  const resetTok = parseResetDurationMs(
    headers.get('x-ratelimit-reset-tokens'),
    nowMs,
    maxCapMs,
  );
  const positive = [retryAfter, resetReq, resetTok].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
  );
  if (positive.length > 0) {
    return Math.min(maxCapMs, Math.max(...positive));
  }
  if (retryAfter === 0) return 0;
  return null;
}

export function parseRateLimitDelayFromBodyMs(
  bodyText: string,
  maxCapMs = 120_000,
): number | null {
  if (!bodyText) return null;
  const jsonMatch = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)(ms|s|m|h)"/i.exec(bodyText);
  if (jsonMatch) {
    const parsed = parseResetDurationMs(`${jsonMatch[1]}${jsonMatch[2]}`, Date.now(), maxCapMs);
    if (parsed !== null) return parsed;
  }
  const proseMatch =
    /(?:(?:retry|try\s+again|available|resets?)\s+(?:after|in)|wait(?:\s+(?:for|after|in))?)\s+((?:\d+(?:\.\d+)?\s*(?:milliseconds?|msec|ms|seconds?|sec|s|minutes?|min|m|hours?|hr|h)(?![a-z])\s*){1,3})/i.exec(
      bodyText,
    );
  if (!proseMatch) return null;
  const normalized = proseMatch[1]
    .toLowerCase()
    .replace(/milliseconds?|msec/g, 'ms')
    .replace(/seconds?|sec/g, 's')
    .replace(/minutes?|min/g, 'm')
    .replace(/hours?|hr/g, 'h')
    .replace(/\s+/g, '');
  return parseResetDurationMs(normalized, Date.now(), maxCapMs);
}

export function collectEnvApiKeys(
  env: NodeJS.ProcessEnv,
  listVarNames: string[],
  numberedPrefixes: string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushKey = (raw: string | undefined) => {
    if (typeof raw !== 'string') return;
    const cleaned = stripSurroundingQuotes(raw);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  for (const varName of listVarNames) {
    const rawList = env[varName];
    if (typeof rawList !== 'string') continue;
    const unwrapped = stripSurroundingQuotes(rawList);
    if (!unwrapped) continue;
    for (const part of unwrapped.split(/[,;\r\n]+/)) {
      pushKey(part);
    }
  }

  for (const prefix of numberedPrefixes) {
    const pattern = new RegExp(`^${escapeRegExp(prefix)}(?:_(\\d+))?$`);
    const matches: Array<{ index: number; envName: string; rawValue: string }> = [];
    for (const [envName, rawValue] of Object.entries(env)) {
      if (typeof rawValue !== 'string') continue;
      const match = pattern.exec(envName);
      if (!match) continue;
      matches.push({
        index: match[1] === undefined ? -1 : Number(match[1]),
        envName,
        rawValue,
      });
    }
    matches.sort((a, b) => a.index - b.index || a.envName.localeCompare(b.envName));
    for (const entry of matches) {
      pushKey(entry.rawValue);
    }
  }

  return out;
}

export class ApiKeyPool {
  private readonly states = new Map<string, KeyPoolState>();
  private readonly inFlight = new Map<string, number>();
  private cursor = 0;

  acquireKey(key: string): void {
    const cleaned = key.trim();
    if (!cleaned) return;
    this.inFlight.set(cleaned, (this.inFlight.get(cleaned) ?? 0) + 1);
  }

  releaseKey(key: string): void {
    const cleaned = key.trim();
    if (!cleaned) return;
    const next = (this.inFlight.get(cleaned) ?? 0) - 1;
    if (next <= 0) {
      this.inFlight.delete(cleaned);
    } else {
      this.inFlight.set(cleaned, next);
    }
  }

  getInFlight(key: string): number {
    const cleaned = key.trim();
    if (!cleaned) return 0;
    return this.inFlight.get(cleaned) ?? 0;
  }

  getCandidateKeys(
    keys: string[],
    nowMs = Date.now(),
    opts?: { strict?: boolean },
  ): string[] {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const k of keys) {
      const cleaned = typeof k === 'string' ? k.trim() : '';
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      unique.push(cleaned);
    }
    if (unique.length === 0) return [];

    const start = ((this.cursor % unique.length) + unique.length) % unique.length;
    const rotated: string[] = [];
    for (let i = 0; i < unique.length; i++) {
      rotated.push(unique[(start + i) % unique.length]);
    }

    const healthy = rotated.filter((k) => {
      const st = this.states.get(k);
      return !st || st.cooldownUntilMs <= nowMs;
    });
    if (healthy.length > 0) {
      // Stable sort keeps sequential round-robin intact while spreading concurrent calls onto idle keys.
      healthy.sort((a, b) => this.getInFlight(a) - this.getInFlight(b));
      return healthy;
    }

    if (opts?.strict) {
      return [];
    }

    let soonestKey = rotated[0];
    let soonestUntil = this.states.get(soonestKey)?.cooldownUntilMs ?? 0;
    for (let i = 1; i < rotated.length; i++) {
      const cand = rotated[i];
      const until = this.states.get(cand)?.cooldownUntilMs ?? 0;
      if (until < soonestUntil) {
        soonestKey = cand;
        soonestUntil = until;
      }
    }
    return [soonestKey];
  }

  recordSuccess(key: string): void {
    const cleaned = key.trim();
    if (!cleaned) return;
    this.states.set(cleaned, {
      cooldownUntilMs: 0,
      failCount: 0,
      lastStatus: 200,
    });
    this.cursor = (this.cursor + 1) >>> 0;
  }

  recordFailure(
    key: string,
    status: number,
    retryAfterMs?: number | null,
    nowMs = Date.now(),
  ): void {
    const cleaned = key.trim();
    if (!cleaned) return;
    const prev = this.states.get(cleaned) ?? {
      cooldownUntilMs: 0,
      failCount: 0,
      lastStatus: null,
    };
    let cooldownMs = 0;
    if (status === 429) {
      const base =
        typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
          ? retryAfterMs
          : DEFAULT_429_COOLDOWN_MS;
      cooldownMs = Math.min(MAX_429_COOLDOWN_MS, Math.max(base, MIN_429_COOLDOWN_MS));
    } else if (status === 401 || status === 402 || status === 403) {
      cooldownMs = AUTH_COOLDOWN_MS;
    } else if ((status >= 500 && status <= 599) || status === 0) {
      cooldownMs = SERVER_ERROR_COOLDOWN_MS;
    }

    this.states.set(cleaned, {
      cooldownUntilMs: cooldownMs > 0 ? nowMs + cooldownMs : prev.cooldownUntilMs,
      failCount: prev.failCount + 1,
      lastStatus: status,
    });
  }

  getCooldownUntilMs(key: string): number {
    const cleaned = key.trim();
    if (!cleaned) return 0;
    return this.states.get(cleaned)?.cooldownUntilMs ?? 0;
  }

  getSoonestCooldownUntilMs(keys: string[], nowMs = Date.now()): number | null {
    const seen = new Set<string>();
    let total = 0;
    let soonest = Infinity;
    for (const k of keys) {
      const cleaned = typeof k === 'string' ? k.trim() : '';
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      total += 1;
      const until = this.states.get(cleaned)?.cooldownUntilMs ?? 0;
      if (until <= nowMs) {
        return null;
      }
      if (until < soonest) {
        soonest = until;
      }
    }
    if (total === 0 || !Number.isFinite(soonest)) return null;
    return soonest;
  }

  getStats(keys: string[], nowMs = Date.now()): KeyPoolStats {
    const seen = new Set<string>();
    let total = 0;
    let cooling = 0;
    for (const k of keys) {
      const cleaned = typeof k === 'string' ? k.trim() : '';
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      total += 1;
      const st = this.states.get(cleaned);
      if (st && st.cooldownUntilMs > nowMs) {
        cooling += 1;
      }
    }
    return {
      total_keys: total,
      healthy_keys: total - cooling,
      cooling_keys: cooling,
    };
  }

  reset(): void {
    this.states.clear();
    this.inFlight.clear();
    this.cursor = 0;
  }
}

export const groqKeyPool = new ApiKeyPool();
export const geminiKeyPool = new ApiKeyPool();
export const nimKeyPool = new ApiKeyPool();
export const cerebrasKeyPool = new ApiKeyPool();
export const sambanovaKeyPool = new ApiKeyPool();
export const mistralKeyPool = new ApiKeyPool();

export function getGroqApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return collectEnvApiKeys(env, ['GROQ_API_KEYS'], ['GROQ_API_KEY']);
}

export function getGeminiApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return collectEnvApiKeys(
    env,
    ['GEMINI_API_KEYS', 'GOOGLE_API_KEYS'],
    ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  );
}

export function getNimApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return collectEnvApiKeys(env, ['NVIDIA_NIM_API_KEYS'], ['NVIDIA_NIM_API_KEY']);
}

export function getCerebrasApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return collectEnvApiKeys(env, ['CEREBRAS_API_KEYS'], ['CEREBRAS_API_KEY']);
}

export function getSambaNovaApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return collectEnvApiKeys(env, ['SAMBANOVA_API_KEYS'], ['SAMBANOVA_API_KEY']);
}

export function getMistralApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return collectEnvApiKeys(env, ['MISTRAL_API_KEYS'], ['MISTRAL_API_KEY']);
}

export function redactSecretValues(text: string, keys: string[]): string {
  let out = String(text || '');
  for (const rawKey of keys) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (key.length < 8) continue;
    if (out.includes(key)) {
      out = out.split(key).join('[redacted]');
    }
  }
  return out;
}

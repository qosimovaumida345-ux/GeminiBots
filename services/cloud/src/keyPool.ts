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

const DEFAULT_429_COOLDOWN_MS = 60_000;
const MIN_429_COOLDOWN_MS = 15_000;
const MAX_429_COOLDOWN_MS = 10 * 60_000;
const AUTH_COOLDOWN_MS = 15 * 60_000;
const SERVER_ERROR_COOLDOWN_MS = 20_000;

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
    return Math.min(maxCapMs, Math.max(0, dateMs - Date.now()));
  }
  return null;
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
  private cursor = 0;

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
    this.cursor = 0;
  }
}

export const groqKeyPool = new ApiKeyPool();
export const geminiKeyPool = new ApiKeyPool();
export const nimKeyPool = new ApiKeyPool();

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

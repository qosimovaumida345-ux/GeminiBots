export const GITHUB_REPO_SLUG = 'qosimovaumida345-ux/GeminiBots';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO_SLUG}`;
export const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases/latest`;
export const RELEASES_FALLBACK_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases/latest`;
export const RELEASES_ALL_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases`;

export interface GitHubReleaseAsset {
  id?: number;
  name: string;
  size: number;
  download_count?: number;
  browser_download_url: string;
  content_type?: string;
}

export interface GitHubReleasePayload {
  tag_name: string;
  name?: string | null;
  html_url?: string;
  published_at?: string | null;
  body?: string | null;
  prerelease?: boolean;
  draft?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface ResolvedReleaseInfo {
  status: 'loading' | 'ready' | 'fallback';
  tagName: string;
  releaseName: string;
  releaseUrl: string;
  publishedAt: string | null;
  installer: GitHubReleaseAsset | null;
  checksumAsset: GitHubReleaseAsset | null;
  updaterManifest: GitHubReleaseAsset | null;
  signatureAsset: GitHubReleaseAsset | null;
  highlights: string[];
  errorMessage: string | null;
}

export function assetUrl(fileName: string): string {
  const clean = fileName.replace(/^\/+/, '');
  const base =
    typeof import.meta !== 'undefined' && import.meta.env && typeof import.meta.env.BASE_URL === 'string'
      ? import.meta.env.BASE_URL
      : './';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}${clean}`;
}

function isSafeHttpsUrl(raw: string | undefined | null): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function selectWindowsInstallerAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const valid = assets.filter(
    (a) => Boolean(a && typeof a.name === 'string' && isSafeHttpsUrl(a.browser_download_url)),
  );
  const setupExe = valid.find((a) => /-setup\.exe$/i.test(a.name.trim()));
  if (setupExe) return setupExe;
  const fallbackExe = valid.find((a) => /\.exe$/i.test(a.name.trim()));
  return fallbackExe ?? null;
}

export function selectChecksumAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (a) =>
        a &&
        /^sha256sums\.txt$/i.test(a.name.trim()) &&
        isSafeHttpsUrl(a.browser_download_url),
    ) ?? null
  );
}

export function selectUpdaterManifestAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (a) =>
        a &&
        /^latest\.json$/i.test(a.name.trim()) &&
        isSafeHttpsUrl(a.browser_download_url),
    ) ?? null
  );
}

export function selectSignatureAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (a) =>
        a &&
        (/-setup\.exe\.sig$/i.test(a.name.trim()) || /\.sig$/i.test(a.name.trim())) &&
        isSafeHttpsUrl(a.browser_download_url),
    ) ?? null
  );
}

export function formatBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return 'Windows x64';
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    return `${mb.toFixed(1)} MB`;
  }
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

export function formatReleaseDate(iso: string | null | undefined): string {
  if (!iso) return 'Latest Build';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'Latest Build';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

export function extractReleaseHighlights(body: string | null | undefined, maxItems = 6): string[] {
  if (!body || typeof body !== 'string') return [];
  const lines = body.split(/\r?\n/);
  const items: string[] = [];
  let seenVersionSection = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^##\s+/.test(trimmed)) {
      if (seenVersionSection || items.length > 0) {
        break;
      }
      seenVersionSection = true;
      continue;
    }
    const bulletMatch = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (!bulletMatch) continue;
    const cleaned = bulletMatch[1]
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    if (cleaned.length >= 8) {
      items.push(cleaned);
    }
    if (items.length >= maxItems) break;
  }
  return items;
}

export function parseReleasePayload(payload: GitHubReleasePayload): ResolvedReleaseInfo {
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const installer = selectWindowsInstallerAsset(assets);
  const checksumAsset = selectChecksumAsset(assets);
  const updaterManifest = selectUpdaterManifestAsset(assets);
  const signatureAsset = selectSignatureAsset(assets);
  const releaseUrl = isSafeHttpsUrl(payload.html_url) ? payload.html_url : RELEASES_FALLBACK_URL;
  const tagName = (payload.tag_name || '').trim() || 'Latest';
  const releaseName = (payload.name || '').trim() || `Gemini Bots ${tagName}`;
  const highlights = extractReleaseHighlights(payload.body);

  return {
    status: installer ? 'ready' : 'fallback',
    tagName,
    releaseName,
    releaseUrl,
    publishedAt: payload.published_at ?? null,
    installer,
    checksumAsset,
    updaterManifest,
    signatureAsset,
    highlights,
    errorMessage: installer ? null : 'Installer asset not listed in release JSON; using GitHub Releases page.',
  };
}

export const DEFAULT_RELEASE_HIGHLIGHTS: string[] = [
  'Visible Persistent Browser (Work / Personal Chrome & Edge profiles) with 2FA Live Handover — zero blind headless traps',
  'Element Picker click-to-source, Active DevTools Console/Network inspection, and Desktop + Mobile Auto-Verify',
  'Safe Undo & Visual Diff review with one-click conflict-safe Undo Last Bot Run and clean clutter-free chat bubbles',
  'Parallel Chats & per-chat Task Queue alongside @Ping mentions, /council debates, and JoinSet /swarm lanes',
  'Workbench Pro Suite: @file/@errors/@git/@port context, Port Manager, API Tester, SQLite & Postgres Explorer, .xlsx/.pdf/.docx/.zip engine, CI auto-diagnostics, DPAPI .env Vault + Pre-Push Leak Guard & .geminibots/rules.md',
  'Pure-Blue Windows Computer Use aura, zero-key Render Cloud proxy (UZS plans), and signed Tauri v2 updates',
];

export const INITIAL_RELEASE_INFO: ResolvedReleaseInfo = {
  status: 'loading',
  tagName: 'v1.0.0',
  releaseName: 'Gemini Bots v1.0.0 Power Suite',
  releaseUrl: RELEASES_FALLBACK_URL,
  publishedAt: null,
  installer: null,
  checksumAsset: null,
  updaterManifest: null,
  signatureAsset: null,
  highlights: DEFAULT_RELEASE_HIGHLIGHTS,
  errorMessage: null,
};

export async function fetchLatestRelease(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedReleaseInfo> {
  try {
    const response = await fetchImpl(RELEASES_API_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
      },
      signal,
    });
    if (!response.ok) {
      return {
        ...INITIAL_RELEASE_INFO,
        status: 'fallback',
        errorMessage: `GitHub API returned HTTP ${response.status}`,
      };
    }
    const payload = (await response.json()) as GitHubReleasePayload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        ...INITIAL_RELEASE_INFO,
        status: 'fallback',
        errorMessage: 'Unexpected release payload format',
      };
    }
    return parseReleasePayload(payload);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return {
      ...INITIAL_RELEASE_INFO,
      status: 'fallback',
      errorMessage: error instanceof Error ? error.message : 'Unable to reach GitHub Releases API',
    };
  }
}

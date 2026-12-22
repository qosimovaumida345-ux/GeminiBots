import { describe, expect, it, vi } from 'vitest';
import {
  extractReleaseHighlights,
  fetchLatestRelease,
  formatBytes,
  formatReleaseDate,
  parseReleasePayload,
  RELEASES_FALLBACK_URL,
  selectAndroidApkAsset,
  selectChecksumAsset,
  selectSignatureAsset,
  selectUpdaterManifestAsset,
  selectWindowsInstallerAsset,
  type GitHubReleaseAsset,
} from '../src/lib/releases';

describe('GitHub Release asset selection', () => {
  it('selects dot-normalized and space-named Windows setup installers cleanly', () => {
    const dotVariant: GitHubReleaseAsset[] = [
      {
        name: 'SHA256SUMS.txt',
        size: 98,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v0.9.0/SHA256SUMS.txt',
      },
      {
        name: 'Gemini.Bots_0.9.0_x64-setup.exe.sig',
        size: 420,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v0.9.0/Gemini.Bots_0.9.0_x64-setup.exe.sig',
      },
      {
        name: 'Gemini.Bots_0.9.0_x64-setup.exe',
        size: 44_564_480,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v0.9.0/Gemini.Bots_0.9.0_x64-setup.exe',
      },
    ];

    const picked = selectWindowsInstallerAsset(dotVariant);
    expect(picked?.name).toBe('Gemini.Bots_0.9.0_x64-setup.exe');
    expect(selectChecksumAsset(dotVariant)?.name).toBe('SHA256SUMS.txt');
    expect(selectSignatureAsset(dotVariant)?.name).toBe('Gemini.Bots_0.9.0_x64-setup.exe.sig');
  });

  it('prefers -setup.exe over other .exe files and rejects unsafe non-https URLs', () => {
    const assets: GitHubReleaseAsset[] = [
      {
        name: 'portable.exe',
        size: 1000,
        browser_download_url: 'https://github.com/example/portable.exe',
      },
      {
        name: 'Gemini Bots_0.9.0_x64-setup.exe',
        size: 50_000_000,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v0.9.0/Gemini%20Bots_0.9.0_x64-setup.exe',
      },
      {
        name: 'evil-setup.exe',
        size: 123,
        browser_download_url: 'javascript:alert(1)',
      },
    ];

    expect(selectWindowsInstallerAsset(assets)?.name).toBe('Gemini Bots_0.9.0_x64-setup.exe');
    expect(selectWindowsInstallerAsset([assets[2]])).toBeNull();
    expect(selectWindowsInstallerAsset([])).toBeNull();
    expect(selectWindowsInstallerAsset(null)).toBeNull();
  });

  it('falls back to generic .exe when no -setup.exe exists and detects latest.json', () => {
    const assets: GitHubReleaseAsset[] = [
      {
        name: 'latest.json',
        size: 512,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v0.9.0/latest.json',
      },
      {
        name: 'GeminiBotsInstaller.exe',
        size: 38_000_000,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v0.9.0/GeminiBotsInstaller.exe',
      },
    ];

    expect(selectWindowsInstallerAsset(assets)?.name).toBe('GeminiBotsInstaller.exe');
    expect(selectUpdaterManifestAsset(assets)?.name).toBe('latest.json');

    const minisAssets: GitHubReleaseAsset[] = [
      {
        name: 'Gemini.Minis_1.3.0_x64-setup.exe',
        size: 46_000_000,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v1.3.0/Gemini.Minis_1.3.0_x64-setup.exe',
      },
    ];
    expect(selectWindowsInstallerAsset(minisAssets)?.name).toBe('Gemini.Minis_1.3.0_x64-setup.exe');

    const dualAssets: GitHubReleaseAsset[] = [
      {
        name: 'Gemini.Minis_1.5.11_x64-setup.exe',
        size: 50_000_000,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v1.5.11/Gemini.Minis_1.5.11_x64-setup.exe',
      },
      {
        name: 'Gemini.Minis.Companion_1.5.11.apk',
        size: 9_800_000,
        browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v1.5.11/Gemini.Minis.Companion_1.5.11.apk',
      },
    ];
    expect(selectAndroidApkAsset(dualAssets)?.name).toBe('Gemini.Minis.Companion_1.5.11.apk');
  });
});

describe('Formatting & payload parsing', () => {
  it('formats byte sizes, UTC dates, and markdown release bullets cleanly', () => {
    expect(formatBytes(44_564_480)).toBe('42.5 MB');
    expect(formatBytes(0)).toBe('Windows x64');
    expect(formatReleaseDate('2026-11-30T12:00:00Z')).toBe('Nov 30, 2026');
    expect(formatReleaseDate('invalid-date')).toBe('Latest Build');

    const highlights = extractReleaseHighlights(`
## [0.9.0]
- **Pure-Blue Computer Use**: Replaced rainbow aura with calm Blue cursor.
- **Ctrl+K Inline Diff**: Added side-by-side preview and Time Machine checkpoints.

## [0.8.0]
- **Older Release Item**: Must not leak into 0.9.0 highlights.
`);
    expect(highlights).toEqual([
      'Pure-Blue Computer Use: Replaced rainbow aura with calm Blue cursor.',
      'Ctrl+K Inline Diff: Added side-by-side preview and Time Machine checkpoints.',
    ]);
  });

  it('parses full release payloads and handles missing installer fallback', () => {
    const parsed = parseReleasePayload({
      tag_name: 'v1.5.11',
      name: 'Gemini Minis v1.5.11',
      html_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/tag/v1.5.11',
      published_at: '2026-12-22T00:00:00Z',
      assets: [
        {
          name: 'Gemini.Minis_1.5.11_x64-setup.exe',
          size: 45_000_000,
          browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v1.5.11/Gemini.Minis_1.5.11_x64-setup.exe',
        },
        {
          name: 'Gemini.Minis.Companion_1.5.11.apk',
          size: 9_800_000,
          browser_download_url: 'https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v1.5.11/Gemini.Minis.Companion_1.5.11.apk',
        },
      ],
    });
    expect(parsed.status).toBe('ready');
    expect(parsed.tagName).toBe('v1.5.11');
    expect(parsed.androidApk?.name).toBe('Gemini.Minis.Companion_1.5.11.apk');

    const missingExe = parseReleasePayload({
      tag_name: 'v0.9.0',
      assets: [],
    });
    expect(missingExe.status).toBe('fallback');
    expect(missingExe.releaseUrl).toBe(RELEASES_FALLBACK_URL);
  });

  it('handles GitHub API rate-limits and network failures gracefully', async () => {
    const mockRateLimited = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
    });
    const res403 = await fetchLatestRelease(undefined, mockRateLimited as unknown as typeof fetch);
    expect(res403.status).toBe('fallback');
    expect(res403.releaseUrl).toBe(RELEASES_FALLBACK_URL);
    expect(res403.errorMessage).toContain('403');

    const mockNotFound = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
    });
    const res404 = await fetchLatestRelease(undefined, mockNotFound as unknown as typeof fetch);
    expect(res404.status).toBe('fallback');
    expect(res404.releaseUrl).toBe(RELEASES_FALLBACK_URL);
    expect(res404.errorMessage).toContain('404');

    const mockNetworkFail = vi.fn().mockRejectedValue(new Error('Network down'));
    const resErr = await fetchLatestRelease(undefined, mockNetworkFail as unknown as typeof fetch);
    expect(resErr.status).toBe('fallback');
    expect(resErr.errorMessage).toBe('Network down');
  });
});

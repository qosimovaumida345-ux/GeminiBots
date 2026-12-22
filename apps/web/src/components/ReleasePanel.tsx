import React, { useState } from 'react';
import {
  ArrowUpRight,
  Bot,
  Check,
  Copy,
  Cpu,
  Download,
  FileCheck2,
  Globe,
  KeyRound,
  Monitor,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Terminal,
} from 'lucide-react';
import {
  DEFAULT_RELEASE_HIGHLIGHTS,
  formatBytes,
  formatReleaseDate,
  GITHUB_REPO_URL,
  RELEASES_ALL_URL,
  type ResolvedReleaseInfo,
} from '../lib/releases';

interface Props {
  release: ResolvedReleaseInfo;
}

type DownloadChannelTab = 'windows' | 'android' | 'verify' | 'updater' | 'source';

const BUNDLE_MODULES = [
  {
    id: 'studio-ui',
    title: 'Gemini Minis App',
    badge: 'Tauri v2 · React',
    desc: 'Light & dark studio workspace with Parallel Chats, Reasoning selector, and Safe Undo diffs.',
    icon: Monitor,
  },
  {
    id: 'rust-sidecar',
    title: 'Native Rust Runtime',
    badge: 'Sidecar Binary',
    desc: 'Zero-dependency local HTTP/SSE agent harness managing SQLite, runs, and tool approvals.',
    icon: Cpu,
  },
  {
    id: 'browser-bridge',
    title: 'Visible Persistent Browser',
    badge: 'Chrome / Edge CDP',
    desc: 'Live Chrome & Edge profiles with 2FA Live Handover, Element Picker, and Auto-Verify.',
    icon: Globe,
  },
  {
    id: 'computer-use',
    title: 'Blue Computer Use',
    badge: 'Win32 UIA',
    desc: 'Window-targeted desktop cursor with Blue Aura readback checks and zero hijacking.',
    icon: Bot,
  },
  {
    id: 'mcp-bridge',
    title: 'Persistent MCP Manager',
    badge: 'stdio / HTTP',
    desc: 'Long-lived MCP sessions (Roblox Studio, Playwright, Context7) with Paste JSON import.',
    icon: PlugZap,
  },
  {
    id: 'dpapi-vault',
    title: 'DPAPI Vault & Leak Guard',
    badge: 'Zero-Key Cloud',
    desc: 'Hardware-backed Windows DPAPI secret storage, pre-push hook, and signed auto-updates.',
    icon: KeyRound,
  },
];

export const ReleasePanel: React.FC<Props> = ({ release }) => {
  const [activeTab, setActiveTab] = useState<DownloadChannelTab>('windows');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const downloadHref = release.installer?.browser_download_url || release.releaseUrl;
  const isDirectExe = Boolean(release.installer);

  const powershellVerifyCmd = release.installer
    ? `Get-FileHash ".\\${release.installer.name}" -Algorithm SHA256`
    : 'Get-FileHash ".\\Gemini*setup.exe" -Algorithm SHA256';

  const cmdVerifyCmd = release.installer
    ? `certutil -hashfile "${release.installer.name}" SHA256`
    : 'certutil -hashfile "Gemini.Bots_x64-setup.exe" SHA256';

  const gitCloneCmd = `git clone ${GITHUB_REPO_URL}.git && cd GeminiBots && npm install && npm run dev`;

  const copyCommand = async (key: string, value: string) => {
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        copied = true;
      }
    } catch {
      // Fallback below
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    }
  };

  return (
    <section id="download" className="download-section" aria-labelledby="release-download-heading">
      {/* Antigravity Download Top Header */}
      <div className="download-page-header">
        <div className="download-heading-lockup">
          <span className="typed-cursor" aria-hidden="true" />
          <h2 id="release-download-heading" className="download-main-heading">
            Download Gemini Minis
          </h2>
        </div>

        <a
          href={RELEASES_ALL_URL}
          target="_blank"
          rel="noreferrer"
          className="agy-btn agy-btn-tonal"
        >
          <span>View previous releases</span>
          <ArrowUpRight size={15} />
        </a>
      </div>

      {/* Antigravity Sticky OS / Channel Selector Bar */}
      <div className="download-os-nav" role="tablist" aria-label="Download options">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'windows'}
          className={`os-nav-pill ${activeTab === 'windows' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('windows')}
        >
          <Monitor size={15} />
          <span>Windows</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'android'}
          className={`os-nav-pill ${activeTab === 'android' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('android')}
        >
          <Smartphone size={15} />
          <span>Android APK</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'verify'}
          className={`os-nav-pill ${activeTab === 'verify' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('verify')}
        >
          <ShieldCheck size={15} />
          <span>Verify SHA-256</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'updater'}
          className={`os-nav-pill ${activeTab === 'updater' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('updater')}
        >
          <RefreshCw size={15} />
          <span>Auto-Updater</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'source'}
          className={`os-nav-pill ${activeTab === 'source' ? 'is-active' : ''}`}
          onClick={() => setActiveTab('source')}
        >
          <Terminal size={15} />
          <span>Build from Source</span>
        </button>
      </div>

      {/* Row 1: Primary Installer Section */}
      <div className="download-row-block">
        <div className="download-row-head">
          <div className="download-title-chip">
            <h3>Gemini Minis Studio</h3>
            <span className="nav-version-chip num-tabular" data-testid="release-tag">
              {release.tagName}
            </span>
          </div>
          <span className="download-meta-inline num-tabular" data-testid="release-size">
            {release.installer ? formatBytes(release.installer.size) : 'Windows x64'} ·{' '}
            {formatReleaseDate(release.publishedAt)} ·{' '}
            {release.updaterManifest && release.signatureAsset
              ? 'Signed Tauri v2'
              : 'NSIS + GitHub Releases'}
          </span>
        </div>

        <p className="download-row-desc">
          Self-contained desktop installer bundling the Studio UI and native Rust agent sidecar.
          No Python, Node.js, or external API keys required — sign in once with Google and build.
        </p>

        <div className="download-cta-cluster">
          <a
            href={downloadHref}
            target={isDirectExe ? undefined : '_blank'}
            rel={isDirectExe ? undefined : 'noreferrer'}
            className="agy-btn agy-btn-primary"
            data-testid="release-download-btn"
          >
            <Download size={16} />
            <span>
              {isDirectExe
                ? `Download for x64 (${release.installer?.name})`
                : 'Download for Windows (.exe)'}
            </span>
          </a>

          <a
            href={release.androidApk?.browser_download_url || release.releaseUrl}
            target={release.androidApk ? undefined : '_blank'}
            rel={release.androidApk ? undefined : 'noreferrer'}
            className="agy-btn agy-btn-tonal"
            data-testid="release-apk-btn"
          >
            <Smartphone size={16} />
            <span>
              {release.androidApk
                ? `Android Companion APK (${formatBytes(release.androidApk.size)})`
                : 'Android Companion (.apk)'}
            </span>
          </a>

          {release.checksumAsset && (
            <a
              href={release.checksumAsset.browser_download_url}
              target="_blank"
              rel="noreferrer"
              className="agy-btn agy-btn-tonal"
              data-testid="release-checksum-link"
            >
              <FileCheck2 size={16} />
              <span>SHA256SUMS.txt</span>
            </a>
          )}

          {release.updaterManifest && (
            <a
              href={release.updaterManifest.browser_download_url}
              target="_blank"
              rel="noreferrer"
              className="agy-btn agy-btn-tonal"
            >
              <span>latest.json</span>
              <ArrowUpRight size={15} />
            </a>
          )}
        </div>

        <div className="download-requirements-line">
          <strong>Minimum Requirements:</strong> Windows 10 / 11 (64-bit, x64) · Microsoft Edge
          WebView2 Runtime (pre-installed on Windows 11)
        </div>

        {release.status === 'loading' && (
          <div className="download-status-note">
            Checking latest Windows installer from GitHub Releases...
          </div>
        )}
        {release.status === 'fallback' && (
          <div className="download-status-note">
            Live GitHub API unavailable right now — linking directly to GitHub Releases.
          </div>
        )}
      </div>

      {/* Row 2: CLI Verification / Updater / Source CodeSnippet */}
      <div className="download-row-block">
        <div className="download-row-head">
          <div className="download-title-chip">
            <h3>
              {activeTab === 'source'
                ? 'Build from Source'
                : activeTab === 'updater'
                  ? 'Signed Tauri v2 Auto-Updater'
                  : activeTab === 'android'
                    ? 'Android Companion APK & USB Auto-Install'
                    : 'Verify Installer Checksum (SHA256)'}
            </h3>
            <span className="nav-version-chip num-tabular">
              {activeTab === 'source'
                ? 'Rust + Node 22 + Kotlin'
                : activeTab === 'updater'
                  ? '.sig + latest.json'
                  : activeTab === 'android'
                    ? 'Android 8–15 · USB/Wi-Fi/Cloud'
                    : 'PowerShell / CMD'}
            </span>
          </div>
        </div>

        {activeTab === 'source' ? (
          <div className="code-snippet-stack">
            <div className="code-snippet-label">Local Development Workspace</div>
            <div className="code-snippet-box">
              <code>{gitCloneCmd}</code>
              <button
                type="button"
                className="code-copy-btn"
                onClick={() => void copyCommand('git', gitCloneCmd)}
                aria-label="Copy source build command"
              >
                {copiedKey === 'git' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === 'git' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        ) : activeTab === 'android' ? (
          <div className="code-snippet-stack">
            <div className="code-snippet-label">Automatic USB ADB Install or Direct APK Sideload</div>
            <div className="code-snippet-box">
              <code>{`adb install -r "${release.androidApk?.name || 'Gemini.Minis.Companion_1.5.11.apk'}"`}</code>
              <button
                type="button"
                className="code-copy-btn"
                onClick={() =>
                  void copyCommand(
                    'apk-adb',
                    `adb install -r "${release.androidApk?.name || 'Gemini.Minis.Companion_1.5.11.apk'}"`,
                  )
                }
                aria-label="Copy ADB install command"
              >
                {copiedKey === 'apk-adb' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === 'apk-adb' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="code-snippet-stack">
            <div className="code-snippet-label">Windows PowerShell (SHA256)</div>
            <div className="code-snippet-box">
              <code>{powershellVerifyCmd}</code>
              <button
                type="button"
                className="code-copy-btn"
                onClick={() => void copyCommand('ps', powershellVerifyCmd)}
                aria-label="Copy SHA-256 PowerShell command"
              >
                {copiedKey === 'ps' ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedKey === 'ps' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>

            {(activeTab === 'verify' || activeTab === 'updater') && (
              <>
                <div className="code-snippet-label">Windows Command Prompt (CMD)</div>
                <div className="code-snippet-box">
                  <code>{cmdVerifyCmd}</code>
                  <button
                    type="button"
                    className="code-copy-btn"
                    onClick={() => void copyCommand('cmd', cmdVerifyCmd)}
                    aria-label="Copy SHA-256 CMD command"
                  >
                    {copiedKey === 'cmd' ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copiedKey === 'cmd' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        <div className="release-highlights-block">
          <div className="code-snippet-label">What&apos;s New in {release.tagName}</div>
          <ul className="release-highlights-clean">
            {(release.highlights.length > 0
              ? release.highlights
              : DEFAULT_RELEASE_HIGHLIGHTS
            ).map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Row 3: Antigravity-Style 2-Column Bundled Modules Grid */}
      <div className="download-row-block">
        <div className="download-row-head">
          <div className="download-title-chip">
            <h3>Included Studio Components</h3>
          </div>
          <span className="download-meta-inline">All-in-one self-contained Windows bundle</span>
        </div>

        <div className="ides-grid">
          {BUNDLE_MODULES.map((mod) => {
            const Icon = mod.icon;
            return (
              <article key={mod.id} className="ide-grid-card">
                <div className="ide-card-top">
                  <div className="ide-card-identity">
                    <span className="ide-icon-circle" aria-hidden="true">
                      <Icon size={18} />
                    </span>
                    <div className="ide-title-wrap">
                      <h4>{mod.title}</h4>
                      <span className="nav-version-chip">{mod.badge}</span>
                    </div>
                  </div>
                </div>
                <p className="ide-card-desc">{mod.desc}</p>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
};

import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileCheck2,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  assetUrl,
  formatBytes,
  formatReleaseDate,
  RELEASES_ALL_URL,
  type ResolvedReleaseInfo,
} from '../lib/releases';
import { MagneticButton } from './MagneticButton';

interface Props {
  release: ResolvedReleaseInfo;
}

export const ReleasePanel: React.FC<Props> = ({ release }) => {
  const [copiedHashCmd, setCopiedHashCmd] = useState(false);

  const downloadHref = release.installer?.browser_download_url || release.releaseUrl;
  const isDirectExe = Boolean(release.installer);
  const logoSrc = assetUrl('logo.png');

  const powershellVerifyCmd = release.installer
    ? `Get-FileHash ".\\${release.installer.name}" -Algorithm SHA256`
    : 'Get-FileHash ".\\Gemini*setup.exe" -Algorithm SHA256';

  const copyCommand = async () => {
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(powershellVerifyCmd);
        copied = true;
      }
    } catch {
      // Fallback below
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = powershellVerifyCmd;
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
      setCopiedHashCmd(true);
      window.setTimeout(() => setCopiedHashCmd(false), 2000);
    }
  };

  return (
    <section id="download" className="section-block" aria-labelledby="release-download-heading">
      <div className="release-card-shell">
        <div className="release-primary-col">
          <div className="release-brand-row">
            <div className="brand-squircle small">
              <img src={logoSrc} alt="Gemini Bots logo" />
            </div>
            <div>
              <span className="section-eyebrow">Windows x64 NSIS Installer</span>
              <h2 id="release-download-heading" className="release-title">
                Ready for Windows 10 &amp; 11.
              </h2>
            </div>
          </div>

          <p className="release-desc">
            Self-contained desktop installer bundling the React Studio UI and native Rust agent
            runtime sidecar. Zero Python, Node.js, or API key setup required — sign in once with
            Google and start building.
          </p>

          <div className="release-meta-grid">
            <div className="release-meta-cell">
              <span className="meta-label">Release Tag</span>
              <strong className="num-tabular" data-testid="release-tag">
                {release.tagName}
              </strong>
            </div>
            <div className="release-meta-cell">
              <span className="meta-label">Package Size</span>
              <strong className="num-tabular" data-testid="release-size">
                {release.installer ? formatBytes(release.installer.size) : 'Windows x64'}
              </strong>
            </div>
            <div className="release-meta-cell">
              <span className="meta-label">Published</span>
              <strong className="num-tabular">{formatReleaseDate(release.publishedAt)}</strong>
            </div>
            <div className="release-meta-cell">
              <span className="meta-label">Auto-Updater</span>
              <strong>
                {release.updaterManifest && release.signatureAsset
                  ? 'Signed (Tauri v2)'
                  : 'NSIS + GitHub Releases'}
              </strong>
            </div>
          </div>

          <div className="release-cta-group">
            <MagneticButton
              href={downloadHref}
              target={isDirectExe ? undefined : '_blank'}
              rel={isDirectExe ? undefined : 'noreferrer'}
              className="btn-primary-blue"
              data-testid="release-download-btn"
            >
              <Download size={18} />
              <span>
                {isDirectExe
                  ? `Download ${release.installer?.name}`
                  : 'Download for Windows (.exe)'}
              </span>
            </MagneticButton>

            {release.checksumAsset && (
              <a
                href={release.checksumAsset.browser_download_url}
                target="_blank"
                rel="noreferrer"
                className="btn-secondary-glass"
                data-testid="release-checksum-link"
              >
                <FileCheck2 size={16} />
                <span>SHA256SUMS.txt</span>
              </a>
            )}

            <a
              href={RELEASES_ALL_URL}
              target="_blank"
              rel="noreferrer"
              className="btn-secondary-glass"
            >
              <ExternalLink size={16} />
              <span>All Releases</span>
            </a>
          </div>

          <div className="checksum-verify-box">
            <div className="checksum-box-head">
              <span className="checksum-title">
                <ShieldCheck size={15} />
                Verify installer integrity in PowerShell
              </span>
              <button
                type="button"
                className="copy-cmd-btn"
                onClick={copyCommand}
                aria-label="Copy SHA-256 PowerShell command"
              >
                {copiedHashCmd ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedHashCmd ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <code className="checksum-cmd">{powershellVerifyCmd}</code>
          </div>
        </div>

        <div className="release-notes-col">
          <div className="notes-header">
            <Sparkles size={15} />
            <strong>Release Highlights ({release.tagName})</strong>
          </div>

          <ul className="release-highlights-list">
            {(release.highlights.length > 0
              ? release.highlights
              : [
                  'Pure-Blue Windows Computer Use aura with visible desktop cursor and OS readback',
                  'Multi-bot @Ping, /council debates, and parallel JoinSet swarm execution',
                  'Ctrl+K inline diffs, Live App Preview Canvas, and Time Machine rewind',
                  'Zero-key Render Cloud proxy with UZS quota plans and signed Tauri v2 updates',
                ]
            ).map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>

          <div className="release-artifacts-footer">
            <div className="release-artifact-pills">
              <span className={`pill-tag ${release.installer ? 'blue' : ''}`}>
                NSIS Installer (.exe)
              </span>
              <span className={`pill-tag ${release.checksumAsset ? 'blue' : ''}`}>
                SHA256SUMS.txt
              </span>
              <span className={`pill-tag ${release.updaterManifest && release.signatureAsset ? 'blue' : ''}`}>
                Tauri v2 Updater (.sig + latest.json)
              </span>
            </div>
            <span>
              Source: <code>github.com/qosimovaumida345-ux/GeminiBots</code>
            </span>
            {release.status === 'loading' && (
              <span className="loading-hint">
                Checking latest Windows release from GitHub Releases...
              </span>
            )}
            {release.status === 'fallback' && (
              <span className="fallback-hint">
                Live GitHub API unavailable right now — linking directly to GitHub Releases.
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};

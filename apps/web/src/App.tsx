import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Layers,
  Mic,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import {
  BOT_SPECIMENS,
  CLOUD_TIERS,
  GEMINI_MODELS,
  SLASH_MODES,
} from './data/studioCatalog';
import {
  assetUrl,
  fetchLatestRelease,
  formatBytes,
  GITHUB_REPO_URL,
  INITIAL_RELEASE_INFO,
  type ResolvedReleaseInfo,
} from './lib/releases';
import { BotAvatarPreview } from './components/BotAvatarPreview';
import { MagneticButton } from './components/MagneticButton';
import { OrbitalBackground } from './components/OrbitalBackground';
import { ReleasePanel } from './components/ReleasePanel';
import { StudioInteractiveShowcase } from './components/StudioInteractiveShowcase';
import { VideoShowcase } from './components/VideoShowcase';

export function App() {
  const [release, setRelease] = useState<ResolvedReleaseInfo>(INITIAL_RELEASE_INFO);
  const [selectedSlashIdx, setSelectedSlashIdx] = useState(0);
  const [selectedBotIdx, setSelectedBotIdx] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchLatestRelease(controller.signal)
      .then((info) => {
        setRelease(info);
      })
      .catch(() => {
        // Request aborted on unmount
      });
    return () => controller.abort();
  }, []);

  const logoSrc = assetUrl('logo.png');
  const isDirectExe = Boolean(release.installer);
  const heroDownloadHref = release.installer?.browser_download_url || release.releaseUrl;
  const activeSlash = SLASH_MODES[selectedSlashIdx];
  const activeBot = BOT_SPECIMENS[selectedBotIdx];

  const handleSlashKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    setSelectedSlashIdx((idx + delta + SLASH_MODES.length) % SLASH_MODES.length);
  };

  return (
    <div className="web-shell">
      <OrbitalBackground />

      <header className="top-nav">
        <div className="top-nav-inner">
          <a href="#top" className="nav-brand">
            <span className="brand-squircle nav">
              <img src={logoSrc} alt="Gemini Bots logo" />
            </span>
            <span className="nav-brand-text">Gemini Bots</span>
          </a>

          <nav className="nav-links" aria-label="Primary navigation">
            <a href="#showcase-video">Demo</a>
            <a href="#studio-showcase">Studio</a>
            <a href="#modes">Slash Modes</a>
            <a href="#models">Gemini 4</a>
            <a href="#pricing">Plans</a>
            <a href="#download">Download</a>
          </nav>

          <div className="nav-actions">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="nav-ghost-link"
              aria-label="Gemini Bots GitHub repository"
            >
              <span>GitHub</span>
              <ExternalLink size={14} />
            </a>
            <a
              href={heroDownloadHref}
              target={isDirectExe ? undefined : '_blank'}
              rel={isDirectExe ? undefined : 'noreferrer'}
              className="nav-download-pill"
            >
              <Download size={14} />
              <span>Windows .exe</span>
            </a>
          </div>
        </div>
      </header>

      <main id="top" className="page-main">
        {/* Hero */}
        <section className="hero-section">
          <div className="hero-orbit-stage">
            <div className="orbit-ring ring-outer" aria-hidden="true" />
            <div className="orbit-ring ring-inner" aria-hidden="true" />
            <div className="hero-emblem-card">
              <img src={logoSrc} alt="Gemini Bots emblem" className="hero-logo-img" />
            </div>
          </div>

          <div className="hero-badge-row">
            <span className="hero-release-pill" data-testid="hero-release-pill">
              <span className="status-dot-blue" />
              <span className="num-tabular">{release.tagName}</span>
              <span>·</span>
              <span>Windows 10 / 11 x64</span>
            </span>
          </div>

          <h1 className="hero-headline">
            The agentic coding studio
            <span className="hero-headline-accent"> built for real Windows workflows.</span>
          </h1>

          <p className="hero-subtitle">
            Orchestrate specialized Gemini 4 bots with <code>@Ping</code> &amp; <code>/council</code>{' '}
            debates, steer real desktop apps with a calm <strong>Blue Computer Use</strong> cursor,
            ship <code>Ctrl+K</code> inline diffs, rewind via Time Machine, and keep zero API keys
            in the client binary.
          </p>

          <div className="hero-cta-row">
            <MagneticButton
              href={heroDownloadHref}
              target={isDirectExe ? undefined : '_blank'}
              rel={isDirectExe ? undefined : 'noreferrer'}
              className="btn-primary-blue hero-cta-btn"
              data-testid="hero-download-btn"
            >
              <Download size={18} />
              <span>Download for Windows (.exe)</span>
            </MagneticButton>

            <MagneticButton href="#showcase-video" className="btn-secondary-glass hero-cta-btn">
              <Play size={17} />
              <span>Watch Studio Demo</span>
            </MagneticButton>
          </div>

          <div className="hero-asset-subline num-tabular" data-testid="hero-asset-subline">
            {release.installer ? (
              <span>
                Latest asset: <strong>{release.installer.name}</strong> ·{' '}
                {formatBytes(release.installer.size)} · SHA-256 verified
              </span>
            ) : (
              <span>
                Latest release hosted on GitHub Releases · NSIS Windows x64 installer
              </span>
            )}
          </div>

          <div className="hero-trust-strip">
            <div className="trust-item">
              <ShieldCheck size={15} />
              <span>Zero Embedded Keys</span>
            </div>
            <div className="trust-item">
              <Cpu size={15} />
              <span>Native Rust Runtime Sidecar</span>
            </div>
            <div className="trust-item">
              <Bot size={15} />
              <span>Pure-Blue OS Cursor</span>
            </div>
            <div className="trust-item">
              <RefreshCw size={15} />
              <span>Tauri v2 Smart Auto-Updater</span>
            </div>
          </div>
        </section>

        {/* Video Showcase */}
        <VideoShowcase />

        {/* Interactive Studio Showcase */}
        <StudioInteractiveShowcase />

        {/* Slash Commands & Gemini 4 Models */}
        <section id="modes" className="section-block" aria-labelledby="modes-heading">
          <div className="section-header">
            <span className="section-eyebrow">Command Harness</span>
            <h2 id="modes-heading" className="section-title">
              Switch execution rigor with one slash command.
            </h2>
            <p className="section-subtitle">
              From read-only planning to autonomous multi-step loops and parallel worker swarms,
              every mode adapts live inside the composer.
            </p>
          </div>

          <div className="slash-explorer-shell">
            <div className="slash-pill-grid" role="tablist" aria-label="Slash commands">
              {SLASH_MODES.map((mode, idx) => {
                const slug = mode.command.slice(1);
                return (
                  <button
                    key={mode.command}
                    id={`slash-tab-${slug}`}
                    type="button"
                    role="tab"
                    aria-selected={idx === selectedSlashIdx}
                    aria-controls={`slash-panel-${slug}`}
                    className={`slash-pill-btn ${idx === selectedSlashIdx ? 'is-active' : ''}`}
                    onClick={() => setSelectedSlashIdx(idx)}
                    onKeyDown={(e) => handleSlashKeyDown(e, idx)}
                    data-testid={`slash-pill-${slug}`}
                  >
                    <code>{mode.command}</code>
                    <span>{mode.title}</span>
                  </button>
                );
              })}
            </div>

            <div
              id={`slash-panel-${activeSlash.command.slice(1)}`}
              aria-labelledby={`slash-tab-${activeSlash.command.slice(1)}`}
              className="slash-detail-card"
              role="tabpanel"
            >
              <div className="slash-detail-head">
                <div className="slash-detail-title">
                  <Terminal size={18} />
                  <code>{activeSlash.command}</code>
                  <span>{activeSlash.title}</span>
                </div>
                <span className="pill-tag blue">{activeSlash.tag}</span>
              </div>
              <p className="slash-detail-desc">{activeSlash.description}</p>
              <div className="slash-example-bar">
                <span className="example-label">Composer Prompt</span>
                <code>{activeSlash.example}</code>
              </div>
            </div>
          </div>
        </section>

        <section id="models" className="section-block" aria-labelledby="models-heading">
          <div className="section-header">
            <span className="section-eyebrow">Gemini 4 Engine</span>
            <h2 id="models-heading" className="section-title">
              Five specialized models. One unified studio.
            </h2>
            <p className="section-subtitle">
              Every chat, inline diff, computer-use action, and vision capture routes cleanly
              through Render Cloud to the exact Gemini 4 specialist for the job.
            </p>
          </div>

          <div className="models-bento-grid">
            {GEMINI_MODELS.map((model) => (
              <article key={model.id} className="model-glass-card">
                <div className="model-card-top">
                  <span
                    className="model-dot"
                    style={{ backgroundColor: model.accent }}
                    aria-hidden="true"
                  />
                  <span className="model-context-pill num-tabular">{model.context}</span>
                </div>
                <h3 className="model-card-name">{model.name}</h3>
                <div className="model-card-role">{model.role}</div>
                <p className="model-card-summary">{model.summary}</p>
              </article>
            ))}
          </div>
        </section>

        {/* Ecosystem & Security Bento */}
        <section className="section-block" aria-labelledby="ecosystem-heading">
          <div className="section-header">
            <span className="section-eyebrow">Platform Architecture</span>
            <h2 id="ecosystem-heading" className="section-title">
              Bots, Free APIs, Voice &amp; Zero-Key Cloud Security.
            </h2>
          </div>

          <div className="ecosystem-bento-grid">
            <div className="bento-card bento-wide">
              <div className="bento-head">
                <Bot size={18} />
                <h3>22 Vector Bot Shapes · 15 Studio Finishes</h3>
              </div>
              <p>
                Customize specialized bots in Bot Studio with real SQLite persistence, renameable
                identities, gaze-tracking eyes, and click-bounce physics.
              </p>

              <div className="bot-specimen-strip">
                {BOT_SPECIMENS.map((bot, idx) => (
                  <button
                    key={bot.id}
                    type="button"
                    className={`bot-specimen-card ${idx === selectedBotIdx ? 'is-selected' : ''}`}
                    onClick={() => setSelectedBotIdx(idx)}
                  >
                    <BotAvatarPreview bot={bot} size={56} active={idx === selectedBotIdx} />
                    <strong>{bot.name}</strong>
                    <span>{bot.shapeLabel}</span>
                  </button>
                ))}
              </div>
              <div className="bot-selected-caption">
                Selected specimen: <strong>{activeBot.name}</strong> — {activeBot.role}
              </div>
            </div>

            <div className="bento-card">
              <div className="bento-head">
                <Layers size={18} />
                <h3>1,151 Free APIs + MCP &amp; Lazy Skills</h3>
              </div>
              <p>
                Built-in keyless public HTTPS API catalog across 49 categories, stdio/HTTP MCP
                connector presets, and on-demand <code>SKILL.md</code> loading that keeps the
                Context Meter lean.
              </p>
            </div>

            <div className="bento-card">
              <div className="bento-head">
                <Mic size={18} />
                <h3>OpenRouter Studio Voice</h3>
              </div>
              <p>
                Push-to-talk 16kHz WAV microphone capture for STT transcription paired with neural
                voice reply playback — routed through the cloud proxy with zero browser fallbacks.
              </p>
            </div>

            <div className="bento-card">
              <div className="bento-head">
                <KeyRound size={18} />
                <h3>Zero-Key Security, Privacy &amp; Smart Updates</h3>
              </div>
              <p>
                Built-in Google OAuth 2.0 PKCE + Windows DPAPI local encryption + Render Cloud JWT
                proxy. Includes instant Privacy Blur, <code>Ctrl+P</code> Command Palette, and signed
                Tauri v2 auto-updates with zero embedded AI keys.
              </p>
            </div>
          </div>
        </section>

        {/* Render Cloud UZS Tiers */}
        <section id="pricing" className="section-block" aria-labelledby="pricing-heading">
          <div className="section-header">
            <span className="section-eyebrow">Render Cloud Quotas</span>
            <h2 id="pricing-heading" className="section-title">
              Transparent daily token tiers in UZS.
            </h2>
            <p className="section-subtitle">
              Start free on Basic with your Google account, or redeem a single-use activation code
              inside Studio Settings to unlock higher daily throughput.
            </p>
          </div>

          <div className="tiers-grid">
            {CLOUD_TIERS.map((tier) => (
              <article
                key={tier.code}
                className={`tier-card ${tier.featured ? 'is-featured' : ''}`}
                data-testid={`tier-card-${tier.code}`}
              >
                <div className="tier-top">
                  <span className="tier-name">{tier.name}</span>
                  <span className="tier-mult">{tier.multiplier}</span>
                </div>
                <div className="tier-price num-tabular">{tier.priceLabel}</div>
                <div className="tier-quota num-tabular">{tier.dailyQuota}</div>
                <ul className="tier-perks">
                  {tier.perks.map((perk) => (
                    <li key={perk}>
                      <CheckCircle2 size={14} />
                      <span>{perk}</span>
                    </li>
                  ))}
                </ul>
                <a href="#download" className="tier-action-link">
                  <span>Get Started</span>
                  <ArrowRight size={14} />
                </a>
              </article>
            ))}
          </div>
        </section>

        {/* Release & Checksum Panel */}
        <ReleasePanel release={release} />
      </main>

      <footer className="site-footer">
        <div className="footer-inner">
          <div className="footer-brand">
            <span className="brand-squircle nav">
              <img src={logoSrc} alt="" />
            </span>
            <div>
              <strong>Gemini Bots</strong>
              <span>Agentic coding studio for Windows</span>
            </div>
          </div>

          <div className="footer-links">
            <a href="#showcase-video">Video Demo</a>
            <a href="#studio-showcase">Interactive Studio</a>
            <a href="#pricing">UZS Plans</a>
            <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer">
              GitHub Repository
            </a>
            <a href={release.releaseUrl} target="_blank" rel="noreferrer">
              Releases
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;

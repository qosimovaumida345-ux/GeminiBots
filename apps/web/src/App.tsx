import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Cpu,
  Download,
  GitCompareArrows,
  Globe,
  KeyRound,
  Layers,
  Mic,
  Play,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Terminal,
  X,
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
  RELEASES_ALL_URL,
  type ResolvedReleaseInfo,
} from './lib/releases';
import { BotAvatarPreview } from './components/BotAvatarPreview';
import { OrbitalBackground } from './components/OrbitalBackground';
import { ReleasePanel } from './components/ReleasePanel';
import { StudioInteractiveShowcase } from './components/StudioInteractiveShowcase';
import { VideoShowcase } from './components/VideoShowcase';
import { WinterSnowCanvas } from './components/WinterSnowCanvas';

const BOUNCER_ICONS = [
  { label: 'Blue Computer Use', icon: Bot },
  { label: 'Visible Browser', icon: Globe },
  { label: 'Safe Undo Diff', icon: GitCompareArrows },
  { label: 'MCP Bridge', icon: PlugZap },
  { label: 'Rust Sidecar', icon: Cpu },
  { label: 'DPAPI Vault', icon: ShieldCheck },
  { label: 'Terminal Harness', icon: Terminal },
];

export function App() {
  const [release, setRelease] = useState<ResolvedReleaseInfo>(INITIAL_RELEASE_INFO);
  const [selectedSlashIdx, setSelectedSlashIdx] = useState(0);
  const [selectedBotIdx, setSelectedBotIdx] = useState(0);
  const [bannerVisible, setBannerVisible] = useState(true);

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
    <div className="web-shell" data-winter-snow="true">
      <WinterSnowCanvas />
      {/* Sticky Blurred Antigravity Navigation */}
      <header className="top-nav">
        <div className="top-nav-inner">
          <a href="#top" className="nav-brand">
            <span className="brand-squircle nav">
              <img src={logoSrc} alt="Gemini Minis logo" />
            </span>
            <span className="nav-brand-text">Gemini Minis</span>
          </a>

          <nav className="nav-links" aria-label="Primary navigation">
            <a href="#showcase-video">Overview</a>
            <a href="#studio-showcase">Studio</a>
            <a href="#modes">Modes</a>
            <a href="#models">Gemini 4</a>
            <a href="#pricing">Pricing</a>
            <a href="#download">Download</a>
          </nav>

          <div className="nav-actions">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="agy-btn agy-btn-tonal nav-action-pill hide-on-mobile"
              aria-label="Gemini Minis GitHub repository"
            >
              <span>GitHub</span>
              <ArrowUpRight size={14} />
            </a>
            <a href="#download" className="agy-btn agy-btn-primary nav-action-pill">
              <span>Download</span>
              <ArrowDown size={14} />
            </a>
          </div>
        </div>
      </header>

      {/* Thin Dismissible Announcement Bar */}
      {bannerVisible && (
        <div className="announcement-strip" role="region" aria-label="Latest release announcement">
          <div className="announcement-inner">
            <div className="announcement-content">
              <span className="announcement-badge">+ NEW</span>
              <span>
                Gemini Minis &amp; Spark (&gt;40 tok/s) now live in{' '}
                <strong className="num-tabular">{release.tagName}</strong>
              </span>
              <a href="#download" className="announcement-link">
                <span>View release</span>
                <ArrowRight size={13} />
              </a>
            </div>
            <button
              type="button"
              className="announcement-close"
              onClick={() => setBannerVisible(false)}
              aria-label="Dismiss announcement"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      <main id="top" className="page-main">
        {/* Hero Section with Morphing Particles Canvas */}
        <section className="hero-section">
          <div className="hero-particles-layer" aria-hidden="true">
            <OrbitalBackground variant="light" />
          </div>

          <div className="hero-inner">
            <div className="hero-lockup">
              <span className="brand-squircle hero">
                <img src={logoSrc} alt="Gemini Minis emblem" />
              </span>
              <span className="nav-version-chip num-tabular" data-testid="hero-release-pill">
                {release.tagName} · Windows x64
              </span>
            </div>

            <h1 className="hero-headline">
              Experience liftoff with Gemini Minis on Windows
            </h1>

            <p className="hero-subtitle">
              Orchestrate fast Gemini 4 agents with adjustable Low, Medium, and High reasoning,
              drive visible Chrome &amp; Edge sessions, steer Windows apps with{' '}
              <strong>Blue Computer Use</strong>, and keep zero API keys in the client binary.
            </p>

            <div className="hero-cta-row">
              <a
                href={heroDownloadHref}
                target={isDirectExe ? undefined : '_blank'}
                rel={isDirectExe ? undefined : 'noreferrer'}
                className="agy-btn agy-btn-primary hero-cta-btn"
                data-testid="hero-download-btn"
              >
                <Download size={17} />
                <span>Download for Windows (.exe)</span>
              </a>

              <a
                href={release.androidApk?.browser_download_url || release.releaseUrl}
                target={release.androidApk ? undefined : '_blank'}
                rel={release.androidApk ? undefined : 'noreferrer'}
                className="agy-btn agy-btn-tonal hero-cta-btn"
                data-testid="hero-apk-btn"
              >
                <Smartphone size={16} />
                <span>
                  {release.androidApk
                    ? `Android APK (${formatBytes(release.androidApk.size)})`
                    : 'Android Companion (.apk)'}
                </span>
              </a>

              <a href="#showcase-video" className="agy-btn agy-btn-tonal hero-cta-btn">
                <Play size={16} />
                <span>Watch Studio Demo</span>
              </a>
            </div>

            <div className="hero-asset-subline num-tabular" data-testid="hero-asset-subline">
              {release.installer ? (
                <span>
                  Latest installer: <strong>{release.installer.name}</strong> ·{' '}
                  {formatBytes(release.installer.size)} · SHA256 verified
                </span>
              ) : (
                <span>
                  Latest Windows x64 NSIS installer hosted on GitHub Releases · SHA256 verified
                </span>
              )}
            </div>

            <div className="hero-trust-strip">
              <span className="trust-item">
                <ShieldCheck size={14} />
                <span>Zero Embedded Keys</span>
              </span>
              <span className="trust-item">
                <Cpu size={14} />
                <span>Native Rust Runtime Sidecar</span>
              </span>
              <span className="trust-item">
                <Bot size={14} />
                <span>Blue Computer Use</span>
              </span>
              <span className="trust-item">
                <RefreshCw size={14} />
                <span>Tauri v2 Smart Auto-Updater</span>
              </span>
            </div>
          </div>
        </section>

        {/* Rounded Black Showcase Card (Video Demo) */}
        <div className="showcase-black-stage">
          <OrbitalBackground variant="starfield" />
          <div className="showcase-stage-content">
            <VideoShowcase />
          </div>
        </div>

        {/* Antigravity Icon Bouncers Strip */}
        <section className="bouncer-section" aria-label="Core platform capabilities">
          <div className="bouncer-strip">
            {BOUNCER_ICONS.map((item, idx) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.label}
                  className="bouncer-item"
                  style={{ ['--bouncer-delay' as string]: `${idx * 70}ms` }}
                >
                  <div className="bouncer-pill" title={item.label}>
                    <Icon size={24} />
                  </div>
                  <span className="bouncer-label">{item.label}</span>
                </div>
              );
            })}
          </div>
        </section>

        {/* Interactive Studio Showcase in Rounded Dark Frame */}
        <section className="showcase-black-stage">
          <div className="showcase-stage-content showcase-dark-frame">
            <StudioInteractiveShowcase />
          </div>
        </section>

        {/* Slash Commands */}
        <section id="modes" className="editorial-section" aria-labelledby="modes-heading">
          <div className="editorial-head">
            <span className="editorial-eyebrow">Command Harness</span>
            <h2 id="modes-heading" className="editorial-title">
              Built for developers for the agent-first era
            </h2>
            <p className="editorial-subtitle">
              Switch rigor instantly with one slash command — from read-only specs to autonomous
              loops and parallel worker swarms.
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
                  <Terminal size={17} />
                  <code>{activeSlash.command}</code>
                  <span>{activeSlash.title}</span>
                </div>
                <span className="nav-version-chip">{activeSlash.tag}</span>
              </div>
              <p className="slash-detail-desc">{activeSlash.description}</p>
              <div className="code-snippet-box">
                <code>{activeSlash.example}</code>
              </div>
            </div>
          </div>
        </section>

        {/* Gemini 4 Models */}
        <section id="models" className="editorial-section" aria-labelledby="models-heading">
          <div className="editorial-head">
            <span className="editorial-eyebrow">Gemini 4 Engine</span>
            <h2 id="models-heading" className="editorial-title">
              Five specialized &gt;40 tok/s models. One unified studio.
            </h2>
            <p className="editorial-subtitle">
              Pick the exact coding specialist and tune reasoning depth (<code>Low</code>,{' '}
              <code>Medium</code>, or <code>High</code>) right beside the composer bar.
            </p>
          </div>

          <div className="models-bento-grid">
            {GEMINI_MODELS.map((model) => (
              <article key={model.id} className="model-editorial-card">
                <div className="model-card-top">
                  <span
                    className="model-dot"
                    style={{ backgroundColor: model.accent }}
                    aria-hidden="true"
                  />
                  <span className="nav-version-chip num-tabular">{model.context}</span>
                </div>
                <h3 className="model-card-name">{model.name}</h3>
                <div className="model-card-role">{model.role}</div>
                <p className="model-card-summary">{model.summary}</p>
              </article>
            ))}
          </div>
        </section>

        {/* Platform Architecture & Bot Specimens */}
        <section className="editorial-section" aria-labelledby="ecosystem-heading">
          <div className="editorial-head">
            <span className="editorial-eyebrow">Platform Architecture</span>
            <h2 id="ecosystem-heading" className="editorial-title">
              Bots, Free APIs, Voice &amp; Zero-Key Cloud Security
            </h2>
          </div>

          <div className="ecosystem-grid">
            <div className="eco-card eco-wide">
              <div className="eco-head">
                <Bot size={18} />
                <h3>41 Glossy Mini Shapes · 30 Pastel &amp; Studio Finishes</h3>
              </div>
              <p>
                Customize Personal and Team Minis in Minis Studio with local SQLite persistence,
                @mini handles, standing responsibilities, gaze-tracking eyes, and click-bounce physics.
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

            <div className="eco-card">
              <div className="eco-head">
                <Layers size={18} />
                <h3>1,151 Free APIs + Persistent MCP</h3>
              </div>
              <p>
                Keyless public HTTPS API catalog across 49 categories, persistent stdio/HTTP MCP
                sessions with Paste JSON import, and lazy <code>SKILL.md</code> loading.
              </p>
            </div>

            <div className="eco-card">
              <div className="eco-head">
                <Mic size={18} />
                <h3>OpenRouter Studio Voice</h3>
              </div>
              <p>
                Push-to-talk 16kHz WAV microphone capture for STT transcription paired with neural
                voice reply playback through the cloud proxy.
              </p>
            </div>

            <div className="eco-card">
              <div className="eco-head">
                <KeyRound size={18} />
                <h3>Zero-Key DPAPI &amp; Smart Updates</h3>
              </div>
              <p>
                Google OAuth 2.0 PKCE + Windows DPAPI local encryption + Render Cloud JWT proxy,
                Privacy Blur, <code>Ctrl+P</code> Command Palette, and signed Tauri v2 auto-updates.
              </p>
            </div>
          </div>
        </section>

        {/* Render Cloud UZS Tiers */}
        <section id="pricing" className="editorial-section" aria-labelledby="pricing-heading">
          <div className="editorial-head">
            <span className="editorial-eyebrow">Render Cloud Quotas</span>
            <h2 id="pricing-heading" className="editorial-title">
              Transparent daily token tiers in UZS
            </h2>
            <p className="editorial-subtitle">
              Start free on Basic with your Google account, or redeem an activation code inside
              Studio Settings for higher daily throughput.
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
                  <span className="nav-version-chip">{tier.multiplier}</span>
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
                <a
                  href="#download"
                  className={`agy-btn ${tier.featured ? 'agy-btn-primary' : 'agy-btn-tonal'} tier-cta`}
                >
                  <span>Get Started</span>
                  <ArrowRight size={14} />
                </a>
              </article>
            ))}
          </div>
        </section>

        {/* Antigravity-Style Download Page Section */}
        <ReleasePanel release={release} />

        {/* Bottom Antigravity Black Starfield CTA Card */}
        <section className="bottom-starfield-cta" aria-label="Final download call to action">
          <OrbitalBackground variant="starfield" />
          <div className="bottom-starfield-inner">
            <div className="bottom-cta-heading-row">
              <h2>Download</h2>
              <span className="typed-cursor large" aria-hidden="true" />
            </div>
            <div className="bottom-cta-actions">
              <a
                href={heroDownloadHref}
                target={isDirectExe ? undefined : '_blank'}
                rel={isDirectExe ? undefined : 'noreferrer'}
                className="agy-btn agy-btn-white"
              >
                <Download size={16} />
                <span>Download for x64 (.exe)</span>
              </a>
              <a
                href={RELEASES_ALL_URL}
                target="_blank"
                rel="noreferrer"
                className="agy-btn agy-btn-dark-ghost"
              >
                <span>Previous Releases</span>
                <ArrowUpRight size={15} />
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Antigravity Editorial Footer with Giant Wordmark */}
      <footer className="site-footer">
        <div className="footer-inner">
          <div className="footer-top-grid">
            <div className="footer-lead">
              <h3>Experience liftoff</h3>
              <p>Agentic coding studio built for real Windows engineering workflows.</p>
            </div>

            <div className="footer-columns">
              <div className="footer-col">
                <div className="footer-col-title">Product</div>
                <a href="#showcase-video">Overview</a>
                <a href="#studio-showcase">Interactive Studio</a>
                <a href="#modes">Slash Commands</a>
                <a href="#models">Gemini 4 Models</a>
                <a href="#download">Download</a>
              </div>
              <div className="footer-col">
                <div className="footer-col-title">Resources</div>
                <a href="#pricing">UZS Cloud Plans</a>
                <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer">
                  GitHub Repository
                </a>
                <a href={release.releaseUrl} target="_blank" rel="noreferrer">
                  Latest Release ({release.tagName})
                </a>
                <a href={RELEASES_ALL_URL} target="_blank" rel="noreferrer">
                  Release Archive
                </a>
              </div>
            </div>
          </div>

          <div className="footer-giant-wordmark" aria-hidden="true">
            Gemini Minis
          </div>

          <div className="footer-bottom-bar">
            <div className="footer-bottom-brand">
              <span className="brand-squircle nav">
                <img src={logoSrc} alt="" />
              </span>
              <span>Gemini Minis · Windows x64</span>
            </div>
            <div className="footer-bottom-links">
              <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer">
                Source
              </a>
              <a href={RELEASES_ALL_URL} target="_blank" rel="noreferrer">
                Releases
              </a>
              <a href="#download">SHA256</a>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;

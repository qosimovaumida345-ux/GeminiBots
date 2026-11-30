import React, { useEffect, useId, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Code2,
  Eye,
  GitBranch,
  History,
  MessageSquareCode,
  Monitor,
  MousePointer2,
  Play,
  RotateCcw,
  Sparkles,
  Users,
} from 'lucide-react';
import { BOT_SPECIMENS } from '../data/studioCatalog';
import { BotAvatarPreview } from './BotAvatarPreview';

type ShowcaseTabId = 'council' | 'computer' | 'diff' | 'vision';

interface CursorKeyframe {
  step: string;
  model: string;
  xPct: number;
  yPct: number;
  action: string;
  target: string;
  readback: string;
}

const CURSOR_STEPS: CursorKeyframe[] = [
  {
    step: '1 / 4 · Plan',
    model: 'Gemini 4 Neon',
    xPct: 24,
    yPct: 30,
    action: 'Inspecting Windows HWND',
    target: 'Windows Terminal · PowerShell',
    readback: 'Blue Aura locked · Target window focused',
  },
  {
    step: '2 / 4 · Click',
    model: 'Gemini 4 Argon',
    xPct: 62,
    yPct: 44,
    action: 'Click · Editor Input',
    target: 'VS Code · src/auth.ts',
    readback: 'UIA element confirmed · Caret active',
  },
  {
    step: '3 / 4 · Type',
    model: 'Gemini 4 Argon',
    xPct: 44,
    yPct: 68,
    action: 'Set Text · npm run test:web',
    target: 'Windows Terminal',
    readback: 'OS readback verified: "npm run test:web"',
  },
  {
    step: '4 / 4 · Verify',
    model: 'Gemini 4 Hydrogen',
    xPct: 76,
    yPct: 26,
    action: 'Vision Check · Green Pass',
    target: 'Browser Live Preview',
    readback: 'Verified Readback · 0 console errors',
  },
];

interface TimeMachineCheckpoint {
  id: string;
  label: string;
  timestamp: string;
  summary: string;
  file: string;
  removedLine: string;
  addedLines: string[];
  previewStatus: string;
  previewRoute: string;
  previewHeadline: string;
  previewDetails: string[];
}

const CHECKPOINTS: TimeMachineCheckpoint[] = [
  {
    id: 'cp-1',
    label: 'Checkpoint #1 · Initial Proxy',
    timestamp: '14:08:12',
    summary: 'Created base Render Cloud SSE proxy handler before rate guard.',
    file: 'services/cloud/src/app.ts',
    removedLine: '- const quotaOk = true;',
    addedLines: [
      '+ const quotaOk = await reserveDailyQuota(user.id, planLimit);',
      '+ if (!quotaOk) return reply.code(429).send({ error: "Daily quota reached" });',
    ],
    previewStatus: 'Draft route compiled · Pending Ctrl+K guard',
    previewRoute: 'http://127.0.0.1:8787/v1/ai/chat/completions',
    previewHeadline: 'SSE Proxy Pre-Reservation Active',
    previewDetails: ['Atomic PostgreSQL reservation', 'Zero client API keys', '429 Guard Ready'],
  },
  {
    id: 'cp-2',
    label: 'Checkpoint #2 · Ctrl+K Inline Diff',
    timestamp: '14:11:45',
    summary: 'Applied Ctrl+K inline diff adding atomic quota rollback & UZS tier header.',
    file: 'apps/desktop/src/components/SettingsView.tsx',
    removedLine: '- <span>Quota: {used}</span>',
    addedLines: [
      '+ <span className="num-tabular">{usedPct.toFixed(1)}% of {plan.dailyLabel}</span>',
      '+ <button onClick={openRedeemModal}>Redeem Code</button>',
    ],
    previewStatus: 'Ctrl+K patch verified · Vitest green (18/18)',
    previewRoute: 'http://127.0.0.1:1420/#settings',
    previewHeadline: 'Quota Meter & Redeem Console',
    previewDetails: ['Pro · 20k UZS / mo (25M/day)', '1.4% used today', 'Single-use code input'],
  },
  {
    id: 'cp-3',
    label: 'Checkpoint #3 · Preview Verified',
    timestamp: '14:14:03',
    summary: 'Live App Preview confirmed responsive layout & clean JWT refresh flow.',
    file: 'apps/web/src/lib/releases.ts',
    removedLine: '- const exe = assets.find((a) => a.name.endsWith(".exe"));',
    addedLines: [
      '+ const exe = selectWindowsInstallerAsset(assets);',
      '+ const sig = selectSignatureAsset(assets);',
    ],
    previewStatus: 'Live Preview: 1440px & 390px passed · Ready to fork or ship',
    previewRoute: 'http://127.0.0.1:4170/#download',
    previewHeadline: 'Release Resolver + Updater Manifest',
    previewDetails: ['Gemini.Bots_0.9.0_x64-setup.exe', 'SHA256SUMS.txt verified', 'Tauri v2 .sig + latest.json'],
  },
];

export const StudioInteractiveShowcase: React.FC = () => {
  const cursorGradId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<ShowcaseTabId>('computer');
  const [cursorIdx, setCursorIdx] = useState(0);
  const [cursorAutoPlaying, setCursorAutoPlaying] = useState(true);
  const [checkpointIdx, setCheckpointIdx] = useState(1);
  const [editorMode, setEditorMode] = useState<'diff' | 'preview'>('diff');
  const [councilRound, setCouncilRound] = useState(2);
  const [snapState, setSnapState] = useState<'clipboard' | 'snap'>('snap');
  const [forkedBanner, setForkedBanner] = useState<string | null>(null);

  useEffect(() => {
    if (activeTab !== 'computer' || !cursorAutoPlaying) return;
    const timer = window.setInterval(() => {
      setCursorIdx((prev) => (prev + 1) % CURSOR_STEPS.length);
    }, 2200);
    return () => window.clearInterval(timer);
  }, [activeTab, cursorAutoPlaying]);

  const currentCursor = CURSOR_STEPS[cursorIdx];
  const currentCheckpoint = CHECKPOINTS[checkpointIdx];
  const pillLeft = currentCursor.xPct > 50;

  const tabs: { id: ShowcaseTabId; label: string; icon: React.ReactNode }[] = [
    { id: 'computer', label: 'Blue Computer Use', icon: <MousePointer2 size={15} /> },
    { id: 'council', label: '@Ping & /council', icon: <Users size={15} /> },
    { id: 'diff', label: 'Ctrl+K & Time Machine', icon: <History size={15} /> },
    { id: 'vision', label: 'Vision Snap & Pet', icon: <Camera size={15} /> },
  ];

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (idx + delta + tabs.length) % tabs.length;
    setActiveTab(tabs[nextIdx].id);
  };

  return (
    <section id="studio-showcase" className="section-block" aria-labelledby="studio-showcase-heading">
      <div className="section-header">
        <span className="section-eyebrow">Interactive Studio Preview</span>
        <h2 id="studio-showcase-heading" className="section-title">
          Built like an orbital engineering workbench.
        </h2>
        <p className="section-subtitle">
          Explore Gemini Bots&apos; core studio capabilities directly below — from calm pure-Blue
          desktop cursor automation to multi-bot /council debates and Time Machine rollbacks.
        </p>
      </div>

      <div className="showcase-tabs-row" role="tablist" aria-label="Studio capability previews">
        {tabs.map((tab, idx) => {
          const isSelected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={`showcase-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={`showcase-panel-${tab.id}`}
              className={`showcase-tab-btn ${isSelected ? 'is-active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
              data-testid={`showcase-tab-${tab.id}`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div
        id={`showcase-panel-${activeTab}`}
        aria-labelledby={`showcase-tab-${activeTab}`}
        className="showcase-surface-card"
        role="tabpanel"
      >
        {activeTab === 'computer' && (
          <div className="sim-computer-layout" data-testid="panel-computer">
            <div className="sim-computer-stage">
              <div className="blue-aura-frame">
                <div className="blue-aura-hud">
                  <span className="status-dot-blue" />
                  <strong>{currentCursor.model}</strong>
                  <span className="hud-sep">·</span>
                  <span>{currentCursor.step}</span>
                  <span className="hud-verified-badge">
                    <CheckCircle2 size={13} />
                    Blue Aura Only
                  </span>
                </div>

                <div className="sim-desktop-windows">
                  <div className="sim-os-window">
                    <div className="sim-os-titlebar">
                      <span>VS Code · src/auth.ts</span>
                      <span className="sim-os-tag">Real Windows App</span>
                    </div>
                    <pre className="sim-code-mini">
{`export async function verifySession(token: string) {
  const claims = await verifyCloudJwt(token);
  return { userId: claims.sub, tier: claims.plan };
}`}
                    </pre>
                  </div>

                  <div className="sim-os-window">
                    <div className="sim-os-titlebar">
                      <span>Windows Terminal · PowerShell</span>
                      <span className="sim-os-tag">Direct Cursor Control</span>
                    </div>
                    <pre className="sim-code-mini">
{`PS C:\\GeminiBots> npm run test:web
✓ 12 tests passed (0 console errors)
✓ OS Readback: verified`}
                    </pre>
                  </div>
                </div>

                <div
                  className={`sim-bot-cursor ${pillLeft ? 'is-pill-left' : ''}`}
                  style={{
                    left: `${currentCursor.xPct}%`,
                    top: `${currentCursor.yPct}%`,
                  }}
                >
                  <svg width="24" height="24" viewBox="0 0 26 26" aria-hidden="true">
                    <defs>
                      <linearGradient id={`webCursorBlue-${cursorGradId}`} x1="0%" y1="0%" x2="100%" y2="100%">
                        <stop offset="0%" stopColor="#93C5FD" />
                        <stop offset="55%" stopColor="#3B82F6" />
                        <stop offset="100%" stopColor="#1D4ED8" />
                      </linearGradient>
                    </defs>
                    <path
                      d="M3 2 L20 11 L12 13.5 L9.5 21 Z"
                      fill={`url(#webCursorBlue-${cursorGradId})`}
                      stroke="#FFFFFF"
                      strokeWidth="1.8"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className="sim-cursor-pill">{currentCursor.action}</span>
                </div>
              </div>
            </div>

            <div className="sim-side-notes">
              <div className="sim-badge-row">
                <span className="pill-tag blue">Standalone Desktop Cursor</span>
                <span className="pill-tag">OS Readback Verified</span>
              </div>
              <h3>Pure Blue Aura. Native OS Cursor.</h3>
              <p>
                Unlike boxed mini-viewers, Gemini Bots steers real Windows applications directly with
                its own visible Blue Bot Cursor — keeping a calm, consistent Blue perimeter aura
                through planning, clicking, typing, and readback checks.
              </p>

              <div className="sim-step-list">
                {CURSOR_STEPS.map((item, idx) => (
                  <button
                    key={item.step}
                    type="button"
                    className={`sim-step-item ${idx === cursorIdx ? 'is-current' : ''}`}
                    onClick={() => {
                      setCursorAutoPlaying(false);
                      setCursorIdx(idx);
                    }}
                  >
                    <div className="sim-step-head">
                      <strong>{item.step}</strong>
                      <span>{item.model}</span>
                    </div>
                    <div className="sim-step-sub">{item.readback}</div>
                  </button>
                ))}
              </div>

              <div className="sim-controls-row">
                <button
                  type="button"
                  className="ghost-action-btn"
                  onClick={() => {
                    setCursorIdx(0);
                    setCursorAutoPlaying(true);
                  }}
                >
                  <Play size={14} />
                  <span>Replay Live Sequence</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'council' && (
          <div className="sim-council-layout" data-testid="panel-council">
            <div className="sim-council-feed">
              <div className="sim-command-banner">
                <code>/council @Architect @Sentinel evaluate Render Cloud SSE proxy &amp; quota rollback</code>
              </div>

              <div className="sim-joined-banner">
                <Sparkles size={14} />
                <span>
                  <strong>@Architect</strong> &amp; <strong>@Sentinel</strong> joined the conversation · Parallel JoinSet (2 lanes)
                </span>
              </div>

              <div className="sim-bot-message">
                <BotAvatarPreview bot={BOT_SPECIMENS[1]} size={40} active />
                <div className="sim-msg-body">
                  <div className="sim-msg-meta">
                    <strong>Architect</strong>
                    <span className="ping-mention">@Gemini</span>
                    <span className="msg-chip">Gemini 4 Kripton (Leaked)</span>
                  </div>
                  <p>
                    Recommend pre-reserving estimated token budget in PostgreSQL before opening the
                    upstream SSE stream, then reconciling exact usage on stream completion.
                  </p>
                </div>
              </div>

              {councilRound >= 2 && (
                <div className="sim-bot-message">
                  <BotAvatarPreview bot={BOT_SPECIMENS[2]} size={40} active />
                  <div className="sim-msg-body">
                    <div className="sim-msg-meta">
                      <strong>Sentinel</strong>
                      <span className="ping-mention">@Architect</span>
                      <span className="msg-chip">Gemini 4 Carbon</span>
                    </div>
                    <p>
                      Agreed, provided aborted SSE streams trigger an immediate compensating credit
                      release and zero upstream API keys ever reach the desktop client bundle.
                    </p>
                  </div>
                </div>
              )}

              <div className="sim-council-table-wrap">
                <table className="sim-council-table">
                  <thead>
                    <tr>
                      <th>Criteria</th>
                      <th>Proposal A (Pre-Reserve)</th>
                      <th>Consensus</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Concurrency Race Safety</td>
                      <td>Atomic SQL Row Lock</td>
                      <td className="ok-cell">Approved 2/2</td>
                    </tr>
                    <tr>
                      <td>Client Secret Exposure</td>
                      <td>0 Keys in Desktop Binary</td>
                      <td className="ok-cell">Enforced</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div className="sim-side-notes">
              <div className="sim-badge-row">
                <span className="pill-tag blue">@Ping Mentions</span>
                <span className="pill-tag">/teamwork &amp; /swarm</span>
              </div>
              <h3>Multi-Bot /council Debate</h3>
              <p>
                Ping specialized bots inline with <code>@BotName</code> or run <code>/council</code>{' '}
                to spawn parallel <code>JoinSet</code> worker lanes, inspect structured Markdown
                tradeoff tables, and merge consensus before writing a single file.
              </p>
              <button
                type="button"
                className="ghost-action-btn"
                onClick={() => setCouncilRound((r) => (r === 1 ? 2 : 1))}
              >
                <MessageSquareCode size={14} />
                <span>{councilRound === 1 ? 'Reveal Sentinel Rebuttal' : 'Replay Debate Step'}</span>
              </button>
            </div>
          </div>
        )}

        {activeTab === 'diff' && (
          <div className="sim-diff-layout" data-testid="panel-diff">
            <div className="sim-timeline-col">
              <div className="sim-timeline-header">
                <History size={15} />
                <span>Time Machine Snapshots</span>
              </div>
              {CHECKPOINTS.map((cp, idx) => (
                <button
                  key={cp.id}
                  type="button"
                  className={`sim-checkpoint-btn ${idx === checkpointIdx ? 'is-active' : ''}`}
                  onClick={() => {
                    setCheckpointIdx(idx);
                    setForkedBanner(null);
                  }}
                >
                  <div className="sim-cp-top">
                    <strong>{cp.label}</strong>
                    <span className="num-tabular">{cp.timestamp}</span>
                  </div>
                  <span>{cp.summary}</span>
                </button>
              ))}
              <button
                type="button"
                className="ghost-action-btn"
                onClick={() => setForkedBanner(`Forked new branch from ${currentCheckpoint.label}`)}
              >
                <GitBranch size={14} />
                <span>Fork From Selected Checkpoint</span>
              </button>
              {forkedBanner && (
                <div className="sim-fork-notice">
                  <CheckCircle2 size={14} />
                  <span>{forkedBanner}</span>
                </div>
              )}
            </div>

            <div className="sim-editor-col">
              <div className="sim-editor-toolbar">
                <div className="sim-editor-file">
                  <Code2 size={14} />
                  <span>{currentCheckpoint.file}</span>
                </div>
                <div className="sim-subtabs" role="group" aria-label="Workspace panel mode">
                  <button
                    type="button"
                    className={`sim-subtab-btn ${editorMode === 'diff' ? 'is-active' : ''}`}
                    onClick={() => setEditorMode('diff')}
                    data-testid="diff-mode-btn"
                  >
                    Ctrl+K Diff
                  </button>
                  <button
                    type="button"
                    className={`sim-subtab-btn ${editorMode === 'preview' ? 'is-active' : ''}`}
                    onClick={() => setEditorMode('preview')}
                    data-testid="preview-mode-btn"
                  >
                    <Monitor size={12} /> Live App Preview
                  </button>
                </div>
              </div>

              {editorMode === 'diff' ? (
                <pre className="sim-diff-block" data-testid="ctrlk-diff-view">
                  <span className="diff-del">{currentCheckpoint.removedLine}</span>
                  {currentCheckpoint.addedLines.map((line) => (
                    <span key={line} className="diff-add">
                      {line}
                    </span>
                  ))}
                </pre>
              ) : (
                <div className="sim-live-preview-canvas" data-testid="live-preview-canvas">
                  <div className="sim-preview-urlbar">{currentCheckpoint.previewRoute}</div>
                  <div className="sim-preview-card">
                    <span className="pill-tag blue">Live App Preview Canvas</span>
                    <h4>{currentCheckpoint.previewHeadline}</h4>
                    <div className="sim-preview-metrics">
                      {currentCheckpoint.previewDetails.map((detail) => (
                        <span key={detail} className="sim-preview-chip">
                          <CheckCircle2 size={12} />
                          {detail}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div className="sim-preview-footer">
                <RotateCcw size={14} />
                <span>{currentCheckpoint.previewStatus}</span>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'vision' && (
          <div className="sim-vision-layout" data-testid="panel-vision">
            <div className="sim-pet-card">
              <div className="sim-pet-bubble" data-testid="vision-pet-bubble">
                <div className="sim-pet-bubble-head">
                  {snapState === 'snap' ? <Eye size={14} /> : <ClipboardCheck size={14} />}
                  <span>
                    {snapState === 'snap'
                      ? 'Window Vision Snap · Windows Terminal (840×420)'
                      : 'Pet Clipboard · Stack Trace Auto-Triage'}
                  </span>
                </div>
                {snapState === 'snap' ? (
                  <>
                    <div className="sim-vision-capture-preview">
                      <span>Region Locked: apps/desktop · Port 1420</span>
                      <code>✓ Contrast AA · 0 clipped buttons · Blue Aura ready</code>
                    </div>
                    <p>
                      Gemini 4 Hydrogen inspected your snapped window region and confirmed clean
                      control alignment with zero overlapping titlebar controls.
                    </p>
                  </>
                ) : (
                  <p>
                    Detected error trace from clipboard: missing{' '}
                    <code>TAURI_SIGNING_PRIVATE_KEY</code> guard on fallback branch. Ready to apply
                    surgical patch without leaving your IDE.
                  </p>
                )}
              </div>
              <div className="sim-pet-dock">
                <BotAvatarPreview bot={BOT_SPECIMENS[4]} size={68} active />
                <div>
                  <strong>Floating Desktop Pet</strong>
                  <span>Frameless transparent companion · Always on top</span>
                </div>
              </div>
            </div>

            <div className="sim-side-notes">
              <div className="sim-badge-row">
                <span className="pill-tag blue">Gemini 4 Hydrogen</span>
                <span className="pill-tag">Clipboard Aware</span>
              </div>
              <h3>Window Vision Snap &amp; Pet Companion</h3>
              <p>
                Capture any desktop window region or copy an error trace — the floating Pet
                Companion parses screenshots and clipboard payloads immediately, rendering clean
                Markdown answers without stealing focus from your IDE.
              </p>
              <div className="sim-controls-row">
                <button
                  type="button"
                  className={`ghost-action-btn ${snapState === 'snap' ? 'is-selected' : ''}`}
                  onClick={() => setSnapState('snap')}
                  data-testid="vision-snap-btn"
                >
                  <Eye size={14} />
                  <span>Window Vision Snap</span>
                </button>
                <button
                  type="button"
                  className={`ghost-action-btn ${snapState === 'clipboard' ? 'is-selected' : ''}`}
                  onClick={() => setSnapState('clipboard')}
                  data-testid="pet-clipboard-btn"
                >
                  <ClipboardCheck size={14} />
                  <span>Pet Clipboard Trigger</span>
                </button>
              </div>
              <div className="sim-snap-status">
                {snapState === 'snap'
                  ? 'Active mode: Region capture routed to Gemini 4 Hydrogen vision bridge.'
                  : 'Active mode: Clipboard stack-trace auto-triaged inside Pet speech bubble.'}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};

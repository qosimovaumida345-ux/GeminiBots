import React, { useEffect, useId, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Code2,
  Crosshair,
  Eye,
  GitCompareArrows,
  Globe,
  Layers,
  MessageSquareCode,
  Monitor,
  MousePointer2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Users,
} from 'lucide-react';
import { BOT_SPECIMENS } from '../data/studioCatalog';
import { BotAvatarPreview } from './BotAvatarPreview';

export type ShowcaseTabId = 'computer' | 'browser' | 'diff' | 'parallel' | 'council' | 'vision';

export interface StudioInteractiveShowcaseProps {
  initialTab?: ShowcaseTabId;
}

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
    target: 'Visible Browser Inspect',
    readback: 'Verified Readback · 0 console errors',
  },
];

interface BrowserPickedElement {
  id: string;
  selector: string;
  label: string;
  sourceLocation: string;
  devtoolsNote: string;
}

const BROWSER_ELEMENTS: BrowserPickedElement[] = [
  {
    id: 'checkout-cta',
    selector: 'button.checkout-cta',
    label: 'Primary Checkout CTA',
    sourceLocation: 'apps/web/src/components/CheckoutCard.tsx:42',
    devtoolsNote: 'Console: 0 errors · Network: POST /v1/checkout 200 OK (38ms)',
  },
  {
    id: 'auth-form',
    selector: 'form[data-testid="oauth-card"]',
    label: 'Google PKCE Sign-In Form',
    sourceLocation: 'apps/desktop/src/components/GoogleAuthModal.tsx:78',
    devtoolsNote: 'Console: 0 warnings · 2FA Live Handover state preserved in profile',
  },
  {
    id: 'mobile-nav',
    selector: 'nav.top-nav-inner',
    label: 'Responsive Header Shell',
    sourceLocation: 'apps/web/src/App.tsx:72',
    devtoolsNote: 'Auto-Verify: Desktop 1440px (0 overflow) · Mobile 390px (0 overflow)',
  },
];

interface DiffLineEntry {
  lineNumber: number;
  kind: 'del' | 'add';
  text: string;
}

interface SafeUndoRun {
  id: string;
  label: string;
  timestamp: string;
  summary: string;
  file: string;
  diffLines: DiffLineEntry[];
  previewStatus: string;
  previewRoute: string;
  previewHeadline: string;
  previewDetails: string[];
}

const SAFE_UNDO_RUNS: SafeUndoRun[] = [
  {
    id: 'run-3',
    label: 'Bot Run #3 · Release & Auto-Verify',
    timestamp: '14:18:09',
    summary: 'Updated Windows release resolver & verified responsive 1440px + 390px layout.',
    file: 'apps/web/src/lib/releases.ts',
    diffLines: [
      { lineNumber: 198, kind: 'del', text: '-   tagName: "v0.9.0",' },
      { lineNumber: 198, kind: 'add', text: '+   tagName: "v1.0.0",' },
      { lineNumber: 199, kind: 'add', text: '+   releaseName: "Gemini Bots v1.0.0 Power Suite",' },
    ],
    previewStatus: 'Auto-Verify: Desktop 1440px & Mobile 390px passed · Clean chat bubbles',
    previewRoute: 'http://127.0.0.1:4170/#download',
    previewHeadline: 'Release Resolver + Signed Updater',
    previewDetails: ['Gemini.Bots_1.0.0_x64-setup.exe', 'SHA256SUMS.txt verified', 'Tauri v2 .sig + latest.json'],
  },
  {
    id: 'run-2',
    label: 'Bot Run #2 · DPAPI Vault & Leak Guard',
    timestamp: '14:14:45',
    summary: 'Protected .env secrets with Windows DPAPI encryption and pre-push leak scan.',
    file: 'services/runtime/src/vault.rs',
    diffLines: [
      { lineNumber: 64, kind: 'del', text: '- let stored = raw_env_value.as_bytes();' },
      { lineNumber: 64, kind: 'add', text: '+ let stored = dpapi_protect_bytes(raw_env_value.as_bytes())?;' },
      { lineNumber: 65, kind: 'add', text: '+ verify_pre_push_leak_guard(&staged_diff)?;' },
    ],
    previewStatus: 'Pre-Push Leak Guard passed · 0 plaintext secrets detected',
    previewRoute: 'http://127.0.0.1:1420/#workbench-vault',
    previewHeadline: 'DPAPI .env Secrets Vault',
    previewDetails: ['Windows DPAPI Encrypted', 'Pre-Push Leak Guard Active', '.geminibots/rules.md enforced'],
  },
  {
    id: 'run-1',
    label: 'Bot Run #1 · Visible Browser Handover',
    timestamp: '14:09:22',
    summary: 'Attached real Chrome Work profile with clean 2FA pause/resume handover.',
    file: 'apps/desktop/src/components/BrowserBar.tsx',
    diffLines: [
      { lineNumber: 31, kind: 'del', text: '- const mode = "headless";' },
      { lineNumber: 31, kind: 'add', text: '+ const profile = selectedProfile; // "Work" | "Personal"' },
      { lineNumber: 32, kind: 'add', text: '+ if (needsManualAuth) await pauseForLiveHandover(profile);' },
    ],
    previewStatus: 'Visible Chrome Work profile verified · Zero blind headless mode',
    previewRoute: 'http://127.0.0.1:1420/#browser-handover',
    previewHeadline: 'Visible Persistent Browser Handover',
    previewDetails: ['Chrome / Edge Work Profile', '2FA Pause & Resume', 'Zero Macro Recording'],
  },
];

interface ParallelChatLane {
  id: string;
  title: string;
  model: string;
  status: string;
  contextTag: string;
  queue: string[];
}

const INITIAL_PARALLEL_LANES: ParallelChatLane[] = [
  {
    id: 'chat-auth',
    title: 'Auth Proxy & DPAPI Vault',
    model: 'Gemini 4 Kripton (Leaked)',
    status: 'Streaming Step 3/4',
    contextTag: '@file @git',
    queue: ['Run Pre-Push Leak Guard check', 'Update .geminibots/rules.md checklist'],
  },
  {
    id: 'chat-browser',
    title: 'Visible Work Browser QA',
    model: 'Gemini 4 Neon',
    status: 'Auto-Verifying 1440px + 390px',
    contextTag: '@port:4170 @errors',
    queue: ['Inspect Network 4xx logs in DevTools'],
  },
  {
    id: 'chat-db',
    title: 'SQLite & Postgres Visual Explorer',
    model: 'Gemini 4 Carbon',
    status: 'Completed · Safe Undo Ready',
    contextTag: '@file schema.sql',
    queue: [],
  },
];

export const StudioInteractiveShowcase: React.FC<StudioInteractiveShowcaseProps> = ({
  initialTab = 'computer',
}) => {
  const cursorGradId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<ShowcaseTabId>(initialTab);
  const [cursorIdx, setCursorIdx] = useState(0);
  const [cursorAutoPlaying, setCursorAutoPlaying] = useState(true);

  const [browserProfile, setBrowserProfile] = useState<'Work' | 'Personal'>('Work');
  const [handoverPaused, setHandoverPaused] = useState(false);
  const [pickedElementId, setPickedElementId] = useState<string>(BROWSER_ELEMENTS[0].id);

  const [selectedRunIdx, setSelectedRunIdx] = useState(0);
  const [editorMode, setEditorMode] = useState<'diff' | 'preview'>('diff');
  const [undoneRunIds, setUndoneRunIds] = useState<Record<string, boolean>>({});

  const [parallelLanes, setParallelLanes] = useState<ParallelChatLane[]>(INITIAL_PARALLEL_LANES);
  const [selectedLaneId, setSelectedLaneId] = useState<string>(INITIAL_PARALLEL_LANES[0].id);

  const [councilRound, setCouncilRound] = useState(2);
  const [snapState, setSnapState] = useState<'clipboard' | 'snap'>('snap');

  useEffect(() => {
    if (activeTab !== 'computer' || !cursorAutoPlaying) return;
    const timer = window.setInterval(() => {
      setCursorIdx((prev) => (prev + 1) % CURSOR_STEPS.length);
    }, 2200);
    return () => window.clearInterval(timer);
  }, [activeTab, cursorAutoPlaying]);

  const currentCursor = CURSOR_STEPS[cursorIdx];
  const currentRun = SAFE_UNDO_RUNS[selectedRunIdx];
  const isCurrentRunUndone = Boolean(undoneRunIds[currentRun.id]);
  const pickedElement =
    BROWSER_ELEMENTS.find((item) => item.id === pickedElementId) ?? BROWSER_ELEMENTS[0];
  const selectedLane =
    parallelLanes.find((lane) => lane.id === selectedLaneId) ?? parallelLanes[0];
  const pillLeft = currentCursor.xPct > 50;

  const tabs: { id: ShowcaseTabId; label: string; icon: React.ReactNode }[] = [
    { id: 'computer', label: 'Blue Computer Use', icon: <MousePointer2 size={15} /> },
    { id: 'browser', label: 'Visible Browser & Inspect', icon: <Globe size={15} /> },
    { id: 'diff', label: 'Safe Undo & Visual Diff', icon: <GitCompareArrows size={15} /> },
    { id: 'parallel', label: 'Parallel Chats & Queue', icon: <Layers size={15} /> },
    { id: 'council', label: '@Ping & /council', icon: <Users size={15} /> },
    { id: 'vision', label: 'Vision Snap & Pet', icon: <Camera size={15} /> },
  ];

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (idx + delta + tabs.length) % tabs.length;
    setActiveTab(tabs[nextIdx].id);
  };

  const handleToggleSafeUndo = () => {
    setUndoneRunIds((prev) => ({
      ...prev,
      [currentRun.id]: !prev[currentRun.id],
    }));
  };

  const handleQueueFollowUp = () => {
    setParallelLanes((prev) =>
      prev.map((lane) => {
        if (lane.id !== selectedLane.id) return lane;
        const nextNum = lane.queue.length + 1;
        return {
          ...lane,
          queue: [...lane.queue, `Follow-up #${nextNum}: Run Desktop + Mobile Auto-Verify`],
        };
      }),
    );
  };

  return (
    <section id="studio-showcase" className="section-block" aria-labelledby="studio-showcase-heading">
      <div className="section-header">
        <span className="section-eyebrow">Interactive Studio Preview</span>
        <h2 id="studio-showcase-heading" className="section-title">
          Built like an orbital engineering workbench.
        </h2>
        <p className="section-subtitle">
          Explore the v1.0.0 Power Suite directly below — from pure-Blue Windows cursor control and
          visible Chrome/Edge Live Handover to Element Picker inspection, conflict-safe undo, and
          parallel chat queues.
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
✓ All Vitest checks passed (0 console errors)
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

        {activeTab === 'browser' && (
          <div className="sim-browser-layout" data-testid="panel-browser">
            <div className="sim-browser-window">
              <div className="sim-browser-chrome">
                <div className="sim-browser-profile-group" role="group" aria-label="Visible browser profile">
                  {(['Work', 'Personal'] as const).map((profile) => (
                    <button
                      key={profile}
                      type="button"
                      className={`sim-subtab-btn ${browserProfile === profile ? 'is-active' : ''}`}
                      onClick={() => setBrowserProfile(profile)}
                      data-testid={`browser-profile-${profile.toLowerCase()}`}
                    >
                      {profile} Profile
                    </button>
                  ))}
                </div>
                <span className="pill-tag blue">
                  {browserProfile === 'Work' ? 'Chrome · Work' : 'Edge · Personal'}
                </span>
              </div>

              <div className="sim-browser-address">
                <span>https://app.localhost:4170/checkout</span>
                <span className={handoverPaused ? 'sim-handover-badge is-paused' : 'sim-handover-badge'}>
                  {handoverPaused ? 'Paused for 2FA / Login' : 'Live Bot Control'}
                </span>
              </div>

              <div className="sim-picker-grid">
                {BROWSER_ELEMENTS.map((el) => (
                  <button
                    key={el.id}
                    type="button"
                    className={`sim-picker-node ${pickedElement.id === el.id ? 'is-picked' : ''}`}
                    onClick={() => setPickedElementId(el.id)}
                    data-testid={`element-pick-${el.id}`}
                  >
                    <div className="sim-picker-node-head">
                      <Crosshair size={13} />
                      <code>{el.selector}</code>
                    </div>
                    <span>{el.label}</span>
                  </button>
                ))}
              </div>

              <div className="sim-devtools-strip" data-testid="devtools-inspect-readout">
                <div className="sim-devtools-row">
                  <Code2 size={14} />
                  <span>
                    Source Jump: <code>{pickedElement.sourceLocation}</code>
                  </span>
                </div>
                <div className="sim-devtools-row">
                  <Terminal size={14} />
                  <span>{pickedElement.devtoolsNote}</span>
                </div>
              </div>
            </div>

            <div className="sim-side-notes">
              <div className="sim-badge-row">
                <span className="pill-tag blue">Visible Persistent Browser</span>
                <span className="pill-tag">Zero Blind Headless Mode</span>
                <span className="pill-tag">Zero Macro Recording</span>
              </div>
              <h3>Live Handover, Element Picker &amp; Auto-Verify</h3>
              <p>
                Run bots inside your real visible Chrome or Edge <code>Work</code> and{' '}
                <code>Personal</code> profiles. Pause cleanly for 2FA or manual sign-in, click any
                rendered element to jump directly to source code, inspect Console/Network failures
                live, and auto-verify Desktop + Mobile viewports.
              </p>

              <div className="sim-controls-row">
                <button
                  type="button"
                  className={`ghost-action-btn ${handoverPaused ? 'is-selected' : ''}`}
                  onClick={() => setHandoverPaused((prev) => !prev)}
                  data-testid="browser-handover-toggle"
                >
                  {handoverPaused ? <Play size={14} /> : <Pause size={14} />}
                  <span>
                    {handoverPaused ? 'Resume Bot Run After 2FA' : 'Pause for 2FA / Live Handover'}
                  </span>
                </button>
              </div>

              <div className="sim-snap-status">
                {handoverPaused
                  ? `Handover active on ${browserProfile} profile: manual 2FA/login unlocked, bot run ready to resume cleanly.`
                  : `Auto-Verify active on ${browserProfile} profile: Desktop 1440px & Mobile 390px passed with 0 Console/Network errors.`}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'diff' && (
          <div className="sim-diff-layout" data-testid="panel-diff">
            <div className="sim-timeline-col">
              <div className="sim-timeline-header">
                <ShieldCheck size={15} />
                <span>Safe Undo · Clean Chat Bubbles</span>
              </div>
              {SAFE_UNDO_RUNS.map((run, idx) => (
                <button
                  key={run.id}
                  type="button"
                  className={`sim-checkpoint-btn ${idx === selectedRunIdx ? 'is-active' : ''}`}
                  onClick={() => setSelectedRunIdx(idx)}
                  data-testid={`safe-undo-run-${run.id}`}
                >
                  <div className="sim-cp-top">
                    <strong>{run.label}</strong>
                    <span className="num-tabular">{run.timestamp}</span>
                  </div>
                  <span>{run.summary}</span>
                </button>
              ))}
              <button
                type="button"
                className="ghost-action-btn"
                onClick={handleToggleSafeUndo}
                data-testid="safe-undo-btn"
              >
                <RotateCcw size={14} />
                <span>{isCurrentRunUndone ? 'Re-Apply Diff Preview' : 'Undo Last Bot Run'}</span>
              </button>
              {isCurrentRunUndone && (
                <div className="sim-undo-notice" data-testid="safe-undo-notice">
                  <CheckCircle2 size={14} />
                  <span>
                    Conflict-safe rollback verified for {currentRun.file} — restored cleanly with 0
                    chat bubble clutter.
                  </span>
                </div>
              )}
            </div>

            <div className="sim-editor-col">
              <div className="sim-editor-toolbar">
                <div className="sim-editor-file">
                  <Code2 size={14} />
                  <span>{currentRun.file}</span>
                </div>
                <div className="sim-subtabs" role="group" aria-label="Workspace panel mode">
                  <button
                    type="button"
                    className={`sim-subtab-btn ${editorMode === 'diff' ? 'is-active' : ''}`}
                    onClick={() => setEditorMode('diff')}
                    data-testid="diff-mode-btn"
                  >
                    Visual Diff (Ctrl+K)
                  </button>
                  <button
                    type="button"
                    className={`sim-subtab-btn ${editorMode === 'preview' ? 'is-active' : ''}`}
                    onClick={() => setEditorMode('preview')}
                    data-testid="preview-mode-btn"
                  >
                    <Monitor size={12} /> Auto-Verify (1440px &amp; 390px)
                  </button>
                </div>
              </div>

              {editorMode === 'diff' ? (
                <div className="sim-diff-block" data-testid="ctrlk-diff-view">
                  {currentRun.diffLines.map((line, i) => (
                    <div
                      key={`${line.lineNumber}-${line.kind}-${i}`}
                      className={`sim-diff-line ${line.kind === 'del' ? 'diff-del' : 'diff-add'}`}
                    >
                      <span className="diff-ln num-tabular">{line.lineNumber}</span>
                      <code>{line.text}</code>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="sim-live-preview-canvas" data-testid="live-preview-canvas">
                  <div className="sim-preview-urlbar">{currentRun.previewRoute}</div>
                  <div className="sim-preview-card">
                    <span className="pill-tag blue">Desktop + Mobile Auto-Verify</span>
                    <h4>{currentRun.previewHeadline}</h4>
                    <div className="sim-preview-metrics">
                      {currentRun.previewDetails.map((detail) => (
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
                <CheckCircle2 size={14} />
                <span>{currentRun.previewStatus}</span>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'parallel' && (
          <div className="sim-parallel-layout" data-testid="panel-parallel">
            <div className="sim-parallel-lanes">
              {parallelLanes.map((lane) => {
                const isSelected = lane.id === selectedLane.id;
                return (
                  <button
                    key={lane.id}
                    type="button"
                    className={`sim-lane-card ${isSelected ? 'is-active' : ''}`}
                    onClick={() => setSelectedLaneId(lane.id)}
                    data-testid={`parallel-lane-${lane.id}`}
                  >
                    <div className="sim-lane-top">
                      <strong>{lane.title}</strong>
                      <span className="pill-tag blue">{lane.status}</span>
                    </div>
                    <div className="sim-lane-meta">
                      <span>{lane.model}</span>
                      <code>{lane.contextTag}</code>
                    </div>
                    <div className="sim-lane-queue">
                      {lane.queue.length === 0 ? (
                        <span className="sim-queue-empty">Queue idle — ready for follow-up</span>
                      ) : (
                        lane.queue.map((qItem, qIdx) => (
                          <div key={`${lane.id}-q-${qIdx}`} className="sim-queue-chip">
                            <span className="num-tabular">#{qIdx + 1}</span>
                            <span>{qItem}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="sim-side-notes">
              <div className="sim-badge-row">
                <span className="pill-tag blue">Parallel Chats</span>
                <span className="pill-tag">Per-Chat Task Queue</span>
              </div>
              <h3>Simultaneous Bot Chats &amp; Queued Follow-Ups</h3>
              <p>
                Keep multiple independent bot conversations streaming side by side across different
                files or branches. Queue follow-up tasks per chat so each lane moves straight to the
                next instruction the instant its current step completes.
              </p>

              <div className="sim-controls-row">
                <button
                  type="button"
                  className="ghost-action-btn"
                  onClick={handleQueueFollowUp}
                  data-testid="queue-followup-btn"
                >
                  <Plus size={14} />
                  <span>Queue Follow-Up on {selectedLane.title}</span>
                </button>
              </div>
              <div className="sim-snap-status">
                Active lane: <strong>{selectedLane.title}</strong> · {selectedLane.queue.length}{' '}
                queued follow-up task(s).
              </div>
            </div>
          </div>
        )}

        {activeTab === 'council' && (
          <div className="sim-council-layout" data-testid="panel-council">
            <div className="sim-council-feed">
              <div className="sim-command-banner">
                <code>/council @Architect @Sentinel evaluate Render Cloud SSE proxy &amp; DPAPI vault</code>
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
                      Agreed — encrypt local <code>.env</code> secrets via Windows DPAPI Vault,
                      enforce Pre-Push Leak Guard, and keep zero upstream keys in the client bundle.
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
                      <td>0 Keys + DPAPI Vault</td>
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
                tradeoff tables inside clean chat bubbles, and review Safe Undo diffs before
                shipping.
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

import React, { useEffect, useState } from 'react';
import { Activity, Eye, EyeOff, Monitor, Play, Send, Square, Zap } from 'lucide-react';
import type { BotComputerState, RuntimeApiClient } from '../lib/runtime';
import { SkydiveEmblem } from './SkydiveEmblem';

interface Props {
  client?: RuntimeApiClient | null;
  state: BotComputerState | null;
  busy?: boolean;
  fallbackBotName?: string;
  onToggleSpeed?: (next: 'instant' | 'guided') => Promise<void>;
  onToggleSkydiveLive?: (next: boolean) => Promise<void>;
  onLiveSteer?: (note: string) => Promise<void>;
  onResumeTakeover?: () => Promise<void>;
  onClose: () => Promise<void>;
}

export const BotDesktopPanel: React.FC<Props> = ({
  client,
  state,
  busy = false,
  fallbackBotName = 'Gemini',
  onToggleSpeed,
  onToggleSkydiveLive,
  onLiveSteer,
  onResumeTakeover,
  onClose,
}) => {
  const [steerNote, setSteerNote] = useState('');
  const [showPip, setShowPip] = useState(true);
  const [pipFrameUrl, setPipFrameUrl] = useState<string | null>(null);
  const [reflexNotice, setReflexNotice] = useState<string | null>(null);

  const isSkydiveLive = Boolean(state?.skydive_live);

  useEffect(() => {
    if (!client || !isSkydiveLive || !showPip) {
      return;
    }
    let alive = true;
    const pullFrame = async () => {
      try {
        const res = await client.getComputerLiveFrame(true);
        if (alive && typeof res?.data_url === 'string' && res.data_url.startsWith('data:image/')) {
          setPipFrameUrl(res.data_url);
        }
      } catch {
        // Ignore transient frame poll errors
      }
    };
    void pullFrame();
    const timer = window.setInterval(() => void pullFrame(), 650);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [client, isSkydiveLive, showPip]);

  if (!state || (!state.active && !state.skydive_live)) return null;

  const botName = state.active_bot_name || fallbackBotName;
  const windowTitle = state.active_window_title || 'Windows Desktop';
  const cursorAction = state.cursor_action && state.cursor_action !== 'idle' ? state.cursor_action : '';
  const phase = (state.phase || 'executing').toLowerCase();
  const isGuided = (state.cursor_speed || 'instant').toLowerCase() === 'guided';
  const isTakeoverPaused = Boolean(state.paused_by_user_takeover);
  const rawFps = typeof state.stream_fps === 'number' && state.stream_fps > 0 ? state.stream_fps : 10;
  const fps = Number.isInteger(rawFps) ? String(rawFps) : rawFps.toFixed(1);
  const latencyMs =
    typeof state.last_action_ms === 'number' && state.last_action_ms > 0
      ? state.last_action_ms
      : typeof state.last_capture_ms === 'number' && state.last_capture_ms > 0
        ? state.last_capture_ms
        : 0;
  const activeGear = (state.active_gear || 'fast').toUpperCase();
  const phaseLabel =
    phase === 'planning'
      ? 'Reasoning Plan'
      : phase === 'verifying'
        ? 'Verifying'
        : phase === 'error'
          ? 'Error'
          : state.active
            ? 'Executing'
            : 'Watching';

  const submitSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = steerNote.trim();
    if (!cleaned) return;
    setSteerNote('');
    if (client) {
      try {
        const res = await client.sendComputerReflex(cleaned);
        if (res?.matched) {
          setReflexNotice(`Reflex · ${res.elapsed_ms ?? 0}ms`);
          window.setTimeout(() => setReflexNotice(null), 2600);
          return;
        }
      } catch {
        // Fall through to live steer note
      }
    }
    if (onLiveSteer) {
      await onLiveSteer(cleaned);
    }
  };

  const previewSrc = pipFrameUrl || state.screenshot_data_url || null;

  return (
    <div className="live-os-status-bar" data-testid="live-os-status-pill" role="status">
      <div className="live-os-status-main">
        <SkydiveEmblem size={18} active={isSkydiveLive || state.active} animated={isSkydiveLive} />
        <Monitor size={13} color="var(--accent-blue)" />
        <span className="live-os-status-text">
          <strong>{botName}</strong> controlling real Windows desktop:{' '}
          <span className="live-os-window-title">{windowTitle}</span>
          {cursorAction && (
            <>
              {' '}
              &middot; <span className="live-os-cursor-action">{cursorAction}</span>
            </>
          )}
        </span>
        <span className="badge blue">{phaseLabel}</span>
        {isSkydiveLive && (
          <span className="badge ok num-tabular" data-testid="skydive-live-badge" title="Real-time DXGI/WIC JPEG feed + Zero-Thinking Computer Use">
            <Activity size={10} /> Computer Use &middot; {fps} FPS &middot; {activeGear}
            {latencyMs > 0 ? ` · ${latencyMs}ms` : ''}
          </span>
        )}
        {reflexNotice && (
          <span className="badge blue num-tabular" data-testid="skydive-reflex-badge">
            {reflexNotice}
          </span>
        )}
        {state.gliding && (
          <span className="badge blue" data-testid="skydive-gliding-badge">
            Gliding
          </span>
        )}
        {isTakeoverPaused && (
          <span className="badge" data-testid="live-os-takeover-badge" style={{ borderColor: '#F59E0B', color: '#F59E0B' }}>
            Paused (Mouse Takeover)
          </span>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {(onLiveSteer || client) && (state.active || isSkydiveLive) && (
          <form className="live-os-steer-form" onSubmit={(e) => void submitSteer(e)}>
            <input
              type="text"
              className="live-os-steer-input"
              placeholder="Redirect or reflex (e.g. stop scrolling)..."
              data-testid="skydive-live-steer-input"
              value={steerNote}
              onChange={(e) => setSteerNote(e.target.value)}
            />
            <button
              type="submit"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 7px', fontSize: 10.5 }}
              disabled={busy || !steerNote.trim()}
              aria-label="Send live redirect"
            >
              <Send size={10} />
            </button>
          </form>
        )}
        {isSkydiveLive && (
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            data-testid="skydive-pip-toggle-btn"
            onClick={() => setShowPip((v) => !v)}
          >
            {showPip ? <EyeOff size={11} /> : <Eye size={11} />} {showPip ? 'Hide PiP' : 'Live PiP'}
          </button>
        )}
        {isTakeoverPaused && onResumeTakeover && (
          <button
            type="button"
            className="pill-btn primary"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            disabled={busy}
            data-testid="live-os-resume-btn"
            onClick={() => void onResumeTakeover()}
          >
            <Play size={11} /> Resume
          </button>
        )}
        {onToggleSkydiveLive && (
          <button
            type="button"
            className={`pill-btn ${isSkydiveLive ? 'primary' : ''}`}
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            disabled={busy}
            data-testid="skydive-live-toggle-btn"
            onClick={() => void onToggleSkydiveLive(!isSkydiveLive)}
          >
            <Activity size={11} /> {isSkydiveLive ? 'Live On' : 'Live Feed'}
          </button>
        )}
        {onToggleSpeed && (
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            disabled={busy}
            data-testid="live-os-speed-btn"
            title="Toggle Skydive Cursor Speed (Instant vs Guided)"
            onClick={() => void onToggleSpeed(isGuided ? 'instant' : 'guided')}
          >
            <Zap size={11} /> {isGuided ? 'Guided' : 'Instant'}
          </button>
        )}
        <button
          type="button"
          className="pill-btn"
          style={{ minHeight: 24, padding: '0 10px', fontSize: 11.5 }}
          disabled={busy}
          data-testid="live-os-stop-btn"
          title="Stop Computer Use (or press Esc twice anywhere)"
          onClick={() => void onClose()}
        >
          <Square size={11} /> Stop · Esc×2
        </button>
      </div>

      {isSkydiveLive && showPip && previewSrc && (
        <div className="skydive-pip-wrap" data-testid="skydive-live-pip">
          <img
            src={previewSrc}
            alt="Skydive live desktop preview"
            className="skydive-pip-img"
          />
        </div>
      )}
    </div>
  );
};

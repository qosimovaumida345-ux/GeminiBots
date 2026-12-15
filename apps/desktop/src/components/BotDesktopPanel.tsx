import React from 'react';
import { Monitor, Play, Square, Zap } from 'lucide-react';
import type { BotComputerState } from '../lib/runtime';

interface Props {
  state: BotComputerState | null;
  busy?: boolean;
  fallbackBotName?: string;
  onToggleSpeed?: (next: 'instant' | 'guided') => Promise<void>;
  onResumeTakeover?: () => Promise<void>;
  onClose: () => Promise<void>;
}

export const BotDesktopPanel: React.FC<Props> = ({
  state,
  busy = false,
  fallbackBotName = 'Gemini',
  onToggleSpeed,
  onResumeTakeover,
  onClose,
}) => {
  if (!state || !state.active) return null;

  const botName = state.active_bot_name || fallbackBotName;
  const windowTitle = state.active_window_title || 'Windows Desktop';
  const cursorAction = state.cursor_action && state.cursor_action !== 'idle' ? state.cursor_action : '';
  const phase = (state.phase || 'executing').toLowerCase();
  const isGuided = (state.cursor_speed || 'instant').toLowerCase() === 'guided';
  const isTakeoverPaused = Boolean(state.paused_by_user_takeover);
  const phaseLabel =
    phase === 'planning'
      ? 'Reasoning Plan'
      : phase === 'verifying'
        ? 'Verifying'
        : phase === 'error'
          ? 'Error'
          : 'Executing';

  return (
    <div className="live-os-status-bar" data-testid="live-os-status-pill" role="status">
      <div className="live-os-status-main">
        <span className="overlay-status-dot blue" aria-hidden="true" />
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
        {isTakeoverPaused && (
          <span className="badge" data-testid="live-os-takeover-badge" style={{ borderColor: '#F59E0B', color: '#F59E0B' }}>
            Paused (Mouse Takeover)
          </span>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
    </div>
  );
};

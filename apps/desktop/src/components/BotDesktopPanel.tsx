import React from 'react';
import { Monitor, Square } from 'lucide-react';
import type { BotComputerState } from '../lib/runtime';

interface Props {
  state: BotComputerState | null;
  busy?: boolean;
  fallbackBotName?: string;
  onClose: () => Promise<void>;
}

export const BotDesktopPanel: React.FC<Props> = ({
  state,
  busy = false,
  fallbackBotName = 'Gemini',
  onClose,
}) => {
  if (!state || !state.active) return null;

  const botName = state.active_bot_name || fallbackBotName;
  const windowTitle = state.active_window_title || 'Windows Desktop';
  const cursorAction = state.cursor_action && state.cursor_action !== 'idle' ? state.cursor_action : '';
  const phase = (state.phase || 'executing').toLowerCase();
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
      </div>

      <button
        type="button"
        className="pill-btn"
        style={{ minHeight: 24, padding: '0 10px', fontSize: 11.5 }}
        disabled={busy}
        data-testid="live-os-stop-btn"
        onClick={() => void onClose()}
      >
        <Square size={11} /> Stop
      </button>
    </div>
  );
};

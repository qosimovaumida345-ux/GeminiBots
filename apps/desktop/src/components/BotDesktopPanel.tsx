import React, { useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Globe,
  Monitor,
  MousePointer,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { BotComputerState } from '../lib/runtime';

interface Props {
  state: BotComputerState | null;
  busy?: boolean;
  onAction: (payload: {
    mode?: 'browser' | 'win32_desktop';
    action: string;
    url?: string;
    query?: string;
    app?: string;
    arg?: string;
    x?: number;
    y?: number;
    text?: string;
    key?: string;
    delta_y?: number;
  }) => Promise<void>;
  onToggleVisibility: (visible: boolean) => Promise<void>;
  onClose: () => Promise<void>;
}

export const BotDesktopPanel: React.FC<Props> = ({
  state,
  busy = false,
  onAction,
  onToggleVisibility,
  onClose,
}) => {
  const [urlInput, setUrlInput] = useState(
    state?.active_url && state.active_url !== 'about:blank' ? state.active_url : 'https://example.com'
  );
  const [typeInput, setTypeInput] = useState('');
  const imgRef = useRef<HTMLImageElement | null>(null);

  if (!state) return null;

  const isVisible = state.visible_in_ui;

  if (!isVisible) {
    return (
      <div className="bot-desktop-collapsed" data-testid="bot-desktop-hidden-bar">
        <div className="bot-desktop-meta">
          <Monitor size={14} />
          <span>
            Hybrid Bot Computer active ({state.mode === 'win32_desktop' ? state.desktop_name : 'Virtual Browser'})
          </span>
          {state.glow_mode === 'blue' && <span className="badge">Planning (Blue)</span>}
          {state.glow_mode === 'rainbow' && <span className="badge ok">Executing (Rainbow)</span>}
          {state.active && state.glow_mode !== 'rainbow' && state.glow_mode !== 'blue' && (
            <span className="badge ok">Active</span>
          )}
        </div>
        <button
          type="button"
          className="pill-btn"
          data-testid="bot-desktop-show-btn"
          onClick={() => void onToggleVisibility(true)}
        >
          <Eye size={13} /> Watch Screen
        </button>
      </div>
    );
  }

  const handleImageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const targetRect = imgRef.current?.getBoundingClientRect() || e.currentTarget.getBoundingClientRect();
    const vw = state.width || 1280;
    const vh = state.height || 760;
    const relX = Math.max(0, Math.min(1, (e.clientX - targetRect.left) / Math.max(1, targetRect.width)));
    const relY = Math.max(0, Math.min(1, (e.clientY - targetRect.top) / Math.max(1, targetRect.height)));
    const x = Math.round(relX * vw);
    const y = Math.round(relY * vh);
    void onAction({
      mode: (state.mode as 'browser' | 'win32_desktop') || 'browser',
      action: 'click',
      x,
      y,
    });
  };

  return (
    <div className="bot-desktop-panel" data-testid="bot-desktop-panel">
      <div className="bot-desktop-head">
        <div className="bot-desktop-meta">
          <Monitor size={14} />
          <strong>Bot Computer</strong>
          <span className="badge">
            {state.mode === 'win32_desktop' ? state.desktop_name : 'Isolated Browser'}
          </span>
          {state.glow_mode && state.glow_mode !== 'none' && (
            <span className={`badge ${state.glow_mode === 'rainbow' ? 'ok' : ''}`}>
              {state.glow_mode === 'blue' ? 'Planning' : 'Executing'}
            </span>
          )}
          <span className="bot-desktop-coords">
            <MousePointer size={11} /> ({state.screen_cursor_x || state.cursor_x}, {state.screen_cursor_y || state.cursor_y})
          </span>
          {state.active_window_title && (
            <span className="bot-desktop-title" title={state.active_window_title}>
              {state.active_window_title}
            </span>
          )}
        </div>

        <div className="bot-desktop-controls">
          <button
            type="button"
            className="pill-btn"
            disabled={busy}
            data-testid="bot-desktop-refresh-btn"
            onClick={() => void onAction({ mode: state.mode as any, action: 'snapshot' })}
            title="Capture fresh isolated frame"
          >
            <RefreshCw size={12} /> Snapshot
          </button>
          <button
            type="button"
            className="pill-btn"
            data-testid="bot-desktop-hide-btn"
            onClick={() => void onToggleVisibility(false)}
            title="Hide isolated screen (bot continues working quietly)"
          >
            <EyeOff size={12} /> Hide
          </button>
          <button
            type="button"
            className="pill-btn"
            disabled={busy}
            data-testid="bot-desktop-close-btn"
            onClick={() => void onClose()}
            title="Close active computer session"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      <div className="bot-desktop-toolbar">
        <form
          className="bot-desktop-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!urlInput.trim()) return;
            void onAction({ mode: 'browser', action: 'open_url', url: urlInput.trim() });
          }}
        >
          <Globe size={13} />
          <input
            className="studio-input compact"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://..."
          />
          <button type="submit" className="pill-btn" disabled={busy}>
            Go
          </button>
        </form>

        <div className="bot-desktop-quick-apps">
          <button
            type="button"
            className="pill-btn"
            disabled={busy}
            onClick={() => void onAction({ mode: 'win32_desktop', action: 'launch_app', app: 'notepad' })}
          >
            <Terminal size={12} /> Notepad ({state.desktop_name})
          </button>
          <button
            type="button"
            className="pill-btn"
            disabled={busy}
            onClick={() => void onAction({ mode: 'win32_desktop', action: 'launch_app', app: 'calc' })}
          >
            Calc
          </button>
        </div>

        <form
          className="bot-desktop-type-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!typeInput.trim()) return;
            void onAction({
              mode: (state.mode as 'browser' | 'win32_desktop') || 'browser',
              action: state.mode === 'win32_desktop' ? 'set_text' : 'type_text',
              text: typeInput,
            });
            setTypeInput('');
          }}
        >
          <input
            className="studio-input compact"
            value={typeInput}
            onChange={(e) => setTypeInput(e.target.value)}
            placeholder="Write verified text to active window..."
          />
          <button type="submit" className="pill-btn" disabled={busy || !typeInput.trim()}>
            Write
          </button>
        </form>
      </div>

      <div className="bot-desktop-screen" onClick={handleImageClick}>
        {state.screenshot_data_url ? (
          <img
            ref={imgRef}
            src={state.screenshot_data_url}
            alt="Isolated bot computer desktop"
            draggable={false}
          />
        ) : (
          <div className="bot-desktop-empty">
            Click Go, launch Notepad on Windows, or ask a bot to automate your desktop or virtual browser while you watch the live overlay cursor.
          </div>
        )}
      </div>

      {state.verification_ok !== null && state.verification_ok !== undefined && (
        <div className="bot-desktop-log" style={{ borderBottom: '1px solid var(--border)' }}>
          <div className="bot-desktop-log-line">
            {state.verification_ok ? 'Verified Readback:' : 'Readback Warning:'}{' '}
            {(state.verified_text || '').slice(0, 140)}
          </div>
        </div>
      )}

      {state.recent_actions.length > 0 && (
        <div className="bot-desktop-log">
          {state.recent_actions.slice(-4).map((line, i) => (
            <div key={i} className="bot-desktop-log-line">
              {line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

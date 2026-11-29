import React, { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';

export interface ComputerOverlayState {
  active?: boolean;
  phase?: 'idle' | 'planning' | 'executing' | string;
  glow_mode?: 'none' | 'blue' | 'rainbow' | string;
  cursor_x?: number;
  cursor_y?: number;
  screen_cursor_x?: number;
  screen_cursor_y?: number;
  width?: number;
  height?: number;
  cursor_action?: string;
  action_badge?: string;
  active_bot_name?: string;
  active_window_title?: string;
  verified_text?: string;
  verification_ok?: boolean | null;
}

export const ComputerOverlay: React.FC = () => {
  const [overlay, setOverlay] = useState<ComputerOverlayState>(() => {
    if (typeof window === 'undefined') return {};
    const params = new URLSearchParams(window.location.search);
    const phase = params.get('phase') || 'idle';
    const glow = params.get('glow') || (phase === 'planning' ? 'blue' : phase === 'executing' ? 'rainbow' : 'none');
    const sx = Number(params.get('x') || 0);
    const sy = Number(params.get('y') || 0);
    return {
      active: glow !== 'none',
      phase,
      glow_mode: glow,
      screen_cursor_x: sx || undefined,
      screen_cursor_y: sy || undefined,
      action_badge: params.get('badge') || undefined,
      active_bot_name: params.get('bot') || 'Gemini',
      cursor_action: params.get('action') || undefined,
    };
  });

  useEffect(() => {
    document.documentElement.classList.add('overlay-window-mode');
    document.body.classList.add('overlay-window-mode');

    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        unlisten = await listen<ComputerOverlayState>('computer-overlay-state', (ev) => {
          if (ev.payload) {
            setOverlay(ev.payload);
          }
        });
      } catch {
        // Non-Tauri browser preview
      }
    })();

    const onWindowMessage = (e: MessageEvent) => {
      if (e.data && e.data.type === 'computer-overlay-state' && e.data.payload) {
        setOverlay(e.data.payload);
      }
    };
    window.addEventListener('message', onWindowMessage);

    return () => {
      unlisten?.();
      window.removeEventListener('message', onWindowMessage);
    };
  }, []);

  const glow = overlay.glow_mode || 'none';
  if (glow === 'none' && !overlay.active) {
    return null;
  }

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const rawX = overlay.screen_cursor_x ?? overlay.cursor_x ?? 0;
  const rawY = overlay.screen_cursor_y ?? overlay.cursor_y ?? 0;
  const cssX = overlay.screen_cursor_x !== undefined ? rawX / dpr : rawX;
  const cssY = overlay.screen_cursor_y !== undefined ? rawY / dpr : rawY;
  const showCursor = rawX > 0 || rawY > 0;
  const isClick =
    overlay.cursor_action === 'click' ||
    overlay.cursor_action === 'double_click' ||
    overlay.cursor_action === 'right_click';
  const isTyping =
    overlay.cursor_action === 'type' ||
    overlay.cursor_action === 'type_text' ||
    overlay.cursor_action === 'set_text';

  return (
    <div
      className={`computer-overlay-root glow-${glow}`}
      data-testid="computer-overlay-root"
      data-glow={glow}
      data-phase={overlay.phase || 'idle'}
    >
      <div className="computer-overlay-edge-frame" />

      <div className="computer-overlay-hud" data-testid="computer-overlay-hud">
        <span className={`overlay-status-dot ${glow}`} />
        <strong>{overlay.active_bot_name || 'Gemini'}</strong>
        <span className="overlay-phase-tag">
          {glow === 'blue' ? 'Reasoning Plan' : 'Computer Executing'}
        </span>
        {overlay.action_badge && <span className="overlay-action-pill">{overlay.action_badge}</span>}
        {overlay.active_window_title && (
          <span className="overlay-window-pill">{overlay.active_window_title}</span>
        )}
        {overlay.verification_ok === true && (
          <span className="overlay-verify-ok">Verified Readback</span>
        )}
      </div>

      {showCursor && (
        <div
          className={`computer-overlay-cursor ${isClick ? 'is-clicking' : ''} ${isTyping ? 'is-typing' : ''}`}
          data-testid="computer-overlay-cursor"
          style={{
            transform: `translate3d(${Math.round(cssX)}px, ${Math.round(cssY)}px, 0)`,
          }}
        >
          {isClick && <span className="cursor-click-ripple" />}
          <svg width="26" height="26" viewBox="0 0 26 26" className="cursor-pointer-svg">
            <defs>
              <linearGradient id="overlayCursorGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor={glow === 'blue' ? '#60A5FA' : '#38BDF8'} />
                <stop offset="50%" stopColor={glow === 'blue' ? '#3B82F6' : '#A855F7'} />
                <stop offset="100%" stopColor={glow === 'blue' ? '#1D4ED8' : '#EC4899'} />
              </linearGradient>
            </defs>
            <path
              d="M3 2 L20 11 L12 13.5 L9.5 21 Z"
              fill="url(#overlayCursorGrad)"
              stroke="#FFFFFF"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
          </svg>
          <span className="cursor-bot-tag">
            {overlay.active_bot_name || 'Bot'}
            {overlay.cursor_action ? ` · ${overlay.cursor_action}` : ''}
          </span>
        </div>
      )}
    </div>
  );
};

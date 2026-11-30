import React, { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';

export interface ComputerOverlayState {
  active?: boolean;
  phase?: 'idle' | 'planning' | 'executing' | 'verifying' | 'error' | string;
  glow_mode?: 'none' | 'blue' | string;
  cursor_x?: number;
  cursor_y?: number;
  screen_cursor_x?: number;
  screen_cursor_y?: number;
  relative_cursor_x?: number;
  relative_cursor_y?: number;
  mon_x?: number;
  mon_y?: number;
  mon_width?: number;
  mon_height?: number;
  mon_scale?: number;
  monitor_origin_x?: number;
  monitor_origin_y?: number;
  origin_x?: number;
  origin_y?: number;
  width?: number;
  height?: number;
  cursor_action?: string;
  action_badge?: string;
  active_bot_name?: string;
  active_window_title?: string;
  verified_text?: string;
  verification_ok?: boolean | null;
}

export function normalizeOverlayGlow(st: ComputerOverlayState): 'none' | 'blue' {
  const rawGlow = (st.glow_mode || '').toLowerCase();
  const rawPhase = (st.phase || 'idle').toLowerCase();
  const isTerminalPhase = rawPhase === 'idle' || rawPhase === 'done' || rawPhase === 'error';
  if (st.active === false && isTerminalPhase) {
    return 'none';
  }
  if (rawGlow === 'none') {
    return st.active || rawPhase === 'planning' || rawPhase === 'executing' || rawPhase === 'verifying'
      ? 'blue'
      : 'none';
  }
  if (st.active || rawPhase === 'planning' || rawPhase === 'executing' || rawPhase === 'verifying' || (rawGlow !== '' && !isTerminalPhase)) {
    return 'blue';
  }
  return 'none';
}

export function getOverlayPhaseLabel(phase?: string): string {
  const p = (phase || 'idle').toLowerCase();
  if (p === 'planning') return 'Reasoning Plan';
  if (p === 'error') return 'Computer Error';
  return 'Computer Executing';
}

export function computeOverlayCursorPosition(overlay: ComputerOverlayState, deviceScale = 1) {
  const scale = overlay.mon_scale && overlay.mon_scale > 0 ? overlay.mon_scale : deviceScale > 0 ? deviceScale : 1;
  const hasRelative =
    overlay.relative_cursor_x !== undefined || overlay.relative_cursor_y !== undefined;
  const hasScreenCoords =
    overlay.screen_cursor_x !== undefined || overlay.screen_cursor_y !== undefined;
  const rawX = overlay.relative_cursor_x ?? overlay.screen_cursor_x ?? overlay.cursor_x ?? 0;
  const rawY = overlay.relative_cursor_y ?? overlay.screen_cursor_y ?? overlay.cursor_y ?? 0;
  const originX = overlay.mon_x ?? overlay.monitor_origin_x ?? overlay.origin_x ?? 0;
  const originY = overlay.mon_y ?? overlay.monitor_origin_y ?? overlay.origin_y ?? 0;
  const adjX = hasRelative ? rawX : hasScreenCoords ? rawX - originX : rawX;
  const adjY = hasRelative ? rawY : hasScreenCoords ? rawY - originY : rawY;
  const cssX = hasRelative || hasScreenCoords ? adjX / scale : adjX;
  const cssY = hasRelative || hasScreenCoords ? adjY / scale : adjY;
  const showCursor =
    (hasRelative || hasScreenCoords || overlay.cursor_x !== undefined || overlay.cursor_y !== undefined) &&
    (rawX !== 0 || rawY !== 0);
  return { cssX: Math.round(cssX), cssY: Math.round(cssY), showCursor };
}

export const ComputerOverlay: React.FC = () => {
  const [overlay, setOverlay] = useState<ComputerOverlayState>(() => {
    if (typeof window === 'undefined') return {};
    const params = new URLSearchParams(window.location.search);
    const phase = params.get('phase') || 'idle';
    const rawGlow = params.get('glow');
    const glow: 'none' | 'blue' =
      rawGlow === 'none'
        ? 'none'
        : rawGlow !== null || phase === 'planning' || phase === 'executing' || phase === 'verifying'
          ? 'blue'
          : 'none';
    const hasX = params.has('x');
    const hasY = params.has('y');
    const sx = Number(params.get('x') || 0);
    const sy = Number(params.get('y') || 0);
    const ox = Number(params.get('origin_x') ?? params.get('mon_x') ?? 0);
    const oy = Number(params.get('origin_y') ?? params.get('mon_y') ?? 0);
    const scale = Number(params.get('mon_scale') || 0);
    return {
      active: glow !== 'none',
      phase,
      glow_mode: glow,
      screen_cursor_x: hasX ? sx : undefined,
      screen_cursor_y: hasY ? sy : undefined,
      mon_x: params.has('origin_x') || params.has('mon_x') ? ox : undefined,
      mon_y: params.has('origin_y') || params.has('mon_y') ? oy : undefined,
      mon_scale: scale > 0 ? scale : undefined,
      action_badge: params.get('badge') || undefined,
      active_bot_name: params.get('bot') || 'Gemini',
      active_window_title: params.get('window_title') || undefined,
      cursor_action: params.get('action') || undefined,
    };
  });

  useEffect(() => {
    document.documentElement.classList.add('overlay-window-mode');
    document.body.classList.add('overlay-window-mode');

    let unlistenState: (() => void) | undefined;
    let unlistenUpdate: (() => void) | undefined;
    (async () => {
      try {
        unlistenState = await listen<ComputerOverlayState>('computer-overlay-state', (ev) => {
          if (ev.payload) {
            setOverlay({
              ...ev.payload,
              glow_mode: normalizeOverlayGlow(ev.payload),
            });
          }
        });
        unlistenUpdate = await listen<ComputerOverlayState>('computer-overlay-update', (ev) => {
          if (ev.payload) {
            setOverlay({
              ...ev.payload,
              glow_mode: normalizeOverlayGlow(ev.payload),
            });
          }
        });
      } catch {
        // Non-Tauri browser preview
      }
    })();

    const onWindowMessage = (e: MessageEvent) => {
      if (e.data && e.data.type === 'computer-overlay-state' && e.data.payload) {
        const nextPayload = e.data.payload as ComputerOverlayState;
        setOverlay({
          ...nextPayload,
          glow_mode: normalizeOverlayGlow(nextPayload),
        });
      }
    };
    window.addEventListener('message', onWindowMessage);

    return () => {
      unlistenState?.();
      unlistenUpdate?.();
      window.removeEventListener('message', onWindowMessage);
    };
  }, []);

  const glow = normalizeOverlayGlow(overlay);
  if (glow === 'none' && !overlay.active) {
    return null;
  }

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const { cssX, cssY, showCursor } = computeOverlayCursorPosition(overlay, dpr);

  const isClick =
    overlay.cursor_action === 'click' ||
    overlay.cursor_action === 'double_click' ||
    overlay.cursor_action === 'right_click';
  const isTyping =
    overlay.cursor_action === 'type' ||
    overlay.cursor_action === 'type_text' ||
    overlay.cursor_action === 'set_text';

  const phaseLabel = getOverlayPhaseLabel(overlay.phase);

  return (
    <div
      className="computer-overlay-root glow-blue"
      data-testid="computer-overlay-root"
      data-glow="blue"
      data-phase={overlay.phase || 'idle'}
    >
      <div className="computer-overlay-edge-frame" />

      <div className="computer-overlay-hud" data-testid="computer-overlay-hud">
        <span className="overlay-status-dot blue" />
        <strong>{overlay.active_bot_name || 'Gemini'}</strong>
        <span className="overlay-phase-tag" data-testid="computer-overlay-phase-label">
          {phaseLabel}
        </span>
        {overlay.phase === 'verifying' && overlay.verification_ok !== true && (
          <span className="overlay-action-pill">Verifying</span>
        )}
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
                <stop offset="0%" stopColor="#60A5FA" />
                <stop offset="50%" stopColor="#3B82F6" />
                <stop offset="100%" stopColor="#1D4ED8" />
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

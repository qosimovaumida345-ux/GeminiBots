import React, { useEffect, useId, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { ComputerAnnotation, OverlayCaption } from '../lib/runtime';
import { detectRuntimeConnection } from '../lib/runtime';
import { isTauriDesktop } from '../lib/platform';

export interface ComputerOverlayState {
  active?: boolean;
  phase?: 'idle' | 'planning' | 'executing' | 'verifying' | 'error' | string;
  glow_mode?: 'none' | 'blue' | string;
  cursor_speed?: 'deliberate' | 'instant' | 'guided' | 'default' | 'fastest' | string;
  paused_by_user_takeover?: boolean;
  frame_seq?: number;
  uipi_blocked?: boolean;
  notice_kind?: string | null;
  notice_message?: string | null;
  verification_mode?: 'uia' | 'vision' | 'cdp' | string | null;
  changed?: boolean;
  skydive_live?: boolean;
  stream_fps?: number;
  last_capture_ms?: number;
  last_action_ms?: number;
  active_gear?: string;
  speculative_target_x?: number | null;
  speculative_target_y?: number | null;
  live_transcript?: string | null;
  voice_hold_active?: boolean;
  caption?: OverlayCaption | null;
  annotations?: ComputerAnnotation[];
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
  click_at_ms?: number;
  capture_origin_x?: number;
  capture_origin_y?: number;
  capture_scale?: number;
  action_badge?: string;
  active_bot_name?: string;
  active_window_title?: string;
  active_bot?: string;
  action_summary?: string;
  target_window?: string;
  verified_text?: string;
  verification_ok?: boolean | null;
  updated_at?: string;
}

function isClickCursorAction(action?: string): boolean {
  const a = (action || '').toLowerCase();
  return a === 'click' || a === 'double_click' || a === 'right_click';
}

function snapZero(n: number): number {
  const rounded = Math.round(n);
  return rounded === 0 ? 0 : rounded;
}

export function normalizeOverlayGlow(_st: ComputerOverlayState): 'none' | 'blue' {
  // Full-screen blue edge border frames are disabled in the DeepDive RC.
  return 'none';
}

export function clampCaptionDurationMs(durationMs?: number | null): number {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return 6500;
  }
  return Math.max(3000, Math.min(12000, Math.round(durationMs)));
}

export function isAnnotationActive(ann: ComputerAnnotation, nowMs = Date.now()): boolean {
  if (typeof ann.ttl_ms !== 'number' || !Number.isFinite(ann.ttl_ms) || ann.ttl_ms <= 0) {
    return true;
  }
  if (typeof ann.created_at_ms !== 'number' || !Number.isFinite(ann.created_at_ms) || ann.created_at_ms <= 0) {
    return true;
  }
  return nowMs < ann.created_at_ms + ann.ttl_ms;
}

export function normalizeOverlayAnnotation(
  ann: ComputerAnnotation,
  originX: number,
  originY: number,
  dpr: number,
) {
  const safeDpr = dpr > 0 ? dpr : 1;
  const kind = (ann.kind || ann.shape || 'box').toLowerCase();
  const x = Math.round((ann.x - originX) / safeDpr);
  const y = Math.round((ann.y - originY) / safeDpr);
  const rawW = ann.w ?? ann.width;
  const rawH = ann.h ?? ann.height;
  const rawX2 = ann.x2 ?? ann.to_x;
  const rawY2 = ann.y2 ?? ann.to_y;
  const w = typeof rawW === 'number' && Number.isFinite(rawW) ? Math.max(16, Math.round(rawW / safeDpr)) : 120;
  const h = typeof rawH === 'number' && Number.isFinite(rawH) ? Math.max(16, Math.round(rawH / safeDpr)) : 44;
  const x2 =
    typeof rawX2 === 'number' && Number.isFinite(rawX2)
      ? Math.round((rawX2 - originX) / safeDpr)
      : x + 80;
  const y2 =
    typeof rawY2 === 'number' && Number.isFinite(rawY2)
      ? Math.round((rawY2 - originY) / safeDpr)
      : y;
  return {
    id: ann.id,
    kind,
    x,
    y,
    w,
    h,
    x2,
    y2,
    label: ann.label || '',
    color: ann.color || '#38BDF8',
    stepNumber: ann.step_number,
  };
}

export function getOverlayPhaseLabel(phase?: string): string {
  const p = (phase || 'idle').toLowerCase();
  if (p === 'planning') return 'Reasoning Plan';
  if (p === 'listening') return 'Listening';
  if (p === 'error') return 'Computer Error';
  return 'Computer Executing';
}

export function computeOverlayCursorPosition(overlay: ComputerOverlayState, deviceScale = 1) {
  const scale = overlay.mon_scale && overlay.mon_scale > 0 ? overlay.mon_scale : deviceScale > 0 ? deviceScale : 1;
  const hasRelative =
    overlay.relative_cursor_x !== undefined || overlay.relative_cursor_y !== undefined;
  const hasScreenCoords =
    overlay.screen_cursor_x !== undefined || overlay.screen_cursor_y !== undefined;
  const originX = overlay.mon_x ?? overlay.monitor_origin_x ?? overlay.origin_x ?? 0;
  const originY = overlay.mon_y ?? overlay.monitor_origin_y ?? overlay.origin_y ?? 0;
  const captureScale = (overlay.capture_scale ?? 0) > 0 ? overlay.capture_scale! : 1;
  const rawX = hasRelative ? overlay.relative_cursor_x : hasScreenCoords ? overlay.screen_cursor_x : overlay.cursor_x;
  const rawY = hasRelative ? overlay.relative_cursor_y : hasScreenCoords ? overlay.screen_cursor_y : overlay.cursor_y;
  const hasNumericCoords = Number.isFinite(rawX) && Number.isFinite(rawY);
  const project = (v: number, origin: number, captureOrigin?: number) => {
    if (!hasNumericCoords) return 0;
    if (hasRelative) return v / scale;
    if (hasScreenCoords) return (v - origin) / scale;
    return captureOrigin === undefined ? v : (captureOrigin - origin + v / captureScale) / scale;
  };
  const cssX = project(rawX!, originX, overlay.capture_origin_x);
  const cssY = project(rawY!, originY, overlay.capture_origin_y);
  const isIdleOrInactive =
    overlay.active === false || (overlay.cursor_action || '').toLowerCase() === 'idle';
  const showCursor =
    (hasRelative || hasScreenCoords || overlay.cursor_x !== undefined || overlay.cursor_y !== undefined) &&
    hasNumericCoords &&
    !isIdleOrInactive;
  return { cssX: snapZero(cssX), cssY: snapZero(cssY), showCursor };
}

function readInitialOverlayState(initialState?: ComputerOverlayState): ComputerOverlayState {
  if (initialState) {
    return {
      ...initialState,
      glow_mode: normalizeOverlayGlow(initialState),
    };
  }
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
  const rawOx = Number(params.get('origin_x') ?? params.get('mon_x') ?? 0);
  const rawOy = Number(params.get('origin_y') ?? params.get('mon_y') ?? 0);
  const ox = Number.isFinite(rawOx) ? rawOx : 0;
  const oy = Number.isFinite(rawOy) ? rawOy : 0;
  const scale = Number(params.get('mon_scale') || 0);
  return {
    active: glow !== 'none',
    phase,
    glow_mode: glow,
    screen_cursor_x: hasX ? sx : undefined,
    screen_cursor_y: hasY ? sy : undefined,
    mon_x: params.has('origin_x') || params.has('mon_x') ? ox : undefined,
    mon_y: params.has('origin_y') || params.has('mon_y') ? oy : undefined,
    mon_scale: Number.isFinite(scale) && scale > 0 ? scale : undefined,
    action_badge: params.get('badge') || undefined,
    active_bot_name: params.get('bot') || 'Gemini',
    active_window_title: params.get('window_title') || undefined,
    cursor_action: params.get('action') || undefined,
    updated_at: params.get('updated_at') || undefined,
  };
}

export const ComputerOverlay: React.FC<{ initialState?: ComputerOverlayState }> = ({
  initialState,
}) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [overlay, setOverlay] = useState<ComputerOverlayState>(() =>
    readInitialOverlayState(initialState),
  );
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const [deepDiveActive, setDeepDiveActive] = useState<boolean>(false);
  useEffect(() => {
    document.documentElement.classList.add('overlay-window-mode');
    document.body.classList.add('overlay-window-mode');

    const applyIncomingState = (incoming: ComputerOverlayState) => {
      const normalized: ComputerOverlayState = {
        ...incoming,
        paused_by_user_takeover: false,
        glow_mode: 'none',
      };
      setNowTickMs(Date.now());
      setOverlay(normalized);
    };

    let unlistenState: (() => void) | undefined;
    let unlistenUpdate: (() => void) | undefined;
    let unlistenDeepDive: (() => void) | undefined;
    let unlistenDeepDiveInk: (() => void) | undefined;
    let browserStream: EventSource | null = null;
    let browserDisposed = false;
    let browserRetryTimer: number | null = null;
    (async () => {
      try {
        unlistenState = await listen<ComputerOverlayState>('computer-overlay-state', (ev) => {
          if (ev.payload) applyIncomingState(ev.payload);
        });
        if (browserDisposed) { unlistenState(); return; }
        unlistenUpdate = await listen<ComputerOverlayState>('computer-overlay-update', (ev) => {
          if (ev.payload) applyIncomingState(ev.payload);
        });
        if (browserDisposed) { unlistenUpdate(); return; }
        unlistenDeepDive = await listen<unknown>('deepdive-overlay', (ev) => {
          setDeepDiveActive(Boolean(ev.payload));
        });
        if (browserDisposed) { unlistenDeepDive(); return; }
        unlistenDeepDiveInk = await listen<unknown>('deepdive-ink', (ev) => {
          setDeepDiveActive(Boolean(ev.payload));
        });
        if (browserDisposed) unlistenDeepDiveInk();
      } catch {
        // Non-Tauri browser preview
      }
      if (!isTauriDesktop() && !initialState && !browserDisposed) {
        try {
          const conn = await detectRuntimeConnection();
          if (!conn || browserDisposed) return;
          const base = conn.baseUrl.replace(/\/+$/, '');
          const tokenQuery = conn.token ? `?token=${encodeURIComponent(conn.token)}` : '';
          const headers: Record<string, string> = conn.token
            ? { Authorization: `Bearer ${conn.token}` }
            : {};
          const fetchSnapshot = async () => {
            try {
              const resp = await fetch(`${base}/api/computer/overlay-state`, { headers });
              if (!resp.ok || browserDisposed) return;
              const data = await resp.json();
              if (data?.state && !browserDisposed) {
                applyIncomingState(data.state as ComputerOverlayState);
              }
            } catch {
              // Ignore disconnected preview polling
            }
          };
          await fetchSnapshot();
          if (browserDisposed) return;
          if (typeof EventSource !== 'undefined') {
            browserStream = new EventSource(`${base}/api/computer/stream${tokenQuery}`);
            browserStream.addEventListener('overlay', (ev: MessageEvent) => {
              try {
                const parsed = JSON.parse(ev.data);
                if (parsed && !browserDisposed) {
                  applyIncomingState((parsed.state || parsed) as ComputerOverlayState);
                }
              } catch {
                // Ignore malformed frame
              }
            });
            browserStream.onerror = () => {
              if (!browserDisposed && browserRetryTimer === null) {
                browserRetryTimer = window.setInterval(() => {
                  void fetchSnapshot();
                }, 1500);
              }
            };
          } else {
            browserRetryTimer = window.setInterval(() => {
              void fetchSnapshot();
            }, 1500);
          }
        } catch {
          // Preview runtime unavailable
        }
      }
    })();

    const onWindowMessage = (e: MessageEvent) => {
      if (e.data && e.data.type === 'computer-overlay-state' && e.data.payload) {
        applyIncomingState(e.data.payload as ComputerOverlayState);
      } else if (e.data && e.data.type === 'deepdive-overlay') {
        setDeepDiveActive(Boolean(e.data.payload));
      }
    };
    window.addEventListener('message', onWindowMessage);

    return () => {
      browserDisposed = true;
      browserStream?.close();
      if (browserRetryTimer !== null) window.clearInterval(browserRetryTimer);
      document.documentElement.classList.remove('overlay-window-mode');
      document.body.classList.remove('overlay-window-mode');
      unlistenState?.();
      unlistenUpdate?.();
      unlistenDeepDive?.();
      unlistenDeepDiveInk?.();
      window.removeEventListener('message', onWindowMessage);
    };
  }, []);

  const glow = normalizeOverlayGlow(overlay);
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const { cssX, cssY, showCursor } = computeOverlayCursorPosition(overlay, dpr);
  const annotDpr =
    overlay.mon_scale && overlay.mon_scale > 0
      ? overlay.mon_scale
      : typeof window !== 'undefined'
        ? window.devicePixelRatio || 1
        : 1;
  const annotOriginX = overlay.mon_x ?? overlay.monitor_origin_x ?? overlay.origin_x ?? 0;
  const annotOriginY = overlay.mon_y ?? overlay.monitor_origin_y ?? overlay.origin_y ?? 0;
  const activeAnnotations = (Array.isArray(overlay.annotations) ? overlay.annotations : []).filter((ann) =>
    isAnnotationActive(ann, nowTickMs),
  );
  const rawCaption = overlay.caption;
  const captionDurationMs = clampCaptionDurationMs(rawCaption?.duration_ms);
  const captionExpired = Boolean(
    rawCaption &&
      typeof rawCaption.created_at_ms === 'number' &&
      rawCaption.created_at_ms > 0 &&
      nowTickMs >= rawCaption.created_at_ms + captionDurationMs,
  );
  const showCaption = Boolean(
    !deepDiveActive && rawCaption?.text?.trim() && !captionExpired,
  );
  // Win32 owns the only pointer. The ripple is a stationary click receipt,
  // keyed strictly by a fresh confirmed click_at_ms dispatch timestamp.
  const showClick =
    !deepDiveActive &&
    showCursor &&
    isClickCursorAction(overlay.cursor_action) &&
    typeof overlay.click_at_ms === 'number' &&
    overlay.click_at_ms > 0 &&
    Date.now() - overlay.click_at_ms < 600;
  const isOverlayVisible =
    !deepDiveActive &&
    (Boolean(overlay.active) || showCaption || activeAnnotations.length > 0 || showClick);

  useEffect(() => {
    const now = Date.now();
    const timeouts: number[] = [];
    const list = Array.isArray(overlay.annotations) ? overlay.annotations : [];
    for (const ann of list) {
      if (
        typeof ann.ttl_ms === 'number' &&
        ann.ttl_ms > 0 &&
        typeof ann.created_at_ms === 'number' &&
        ann.created_at_ms > 0
      ) {
        const remaining = ann.created_at_ms + ann.ttl_ms - now;
        if (remaining > 0) {
          timeouts.push(window.setTimeout(() => setNowTickMs(Date.now()), remaining + 20));
        }
      }
    }
    const cap = overlay.caption;
    if (cap?.text) {
      const dur = clampCaptionDurationMs(cap.duration_ms);
      const created =
        typeof cap.created_at_ms === 'number' && cap.created_at_ms > 0
          ? cap.created_at_ms
          : now;
      const remaining = created + dur - now;
      if (remaining > 0) {
        timeouts.push(window.setTimeout(() => setNowTickMs(Date.now()), remaining + 20));
      }
    }
    return () => {
      for (const id of timeouts) window.clearTimeout(id);
    };
  }, [overlay.annotations, overlay.caption]);

  if (!isOverlayVisible) {
    return null;
  }

  const phaseLabel = getOverlayPhaseLabel(overlay.phase);
  const botLabel = overlay.active_bot_name || overlay.active_bot;
  const actionBadge = overlay.action_badge || overlay.action_summary;
  const windowTitle = overlay.active_window_title || overlay.target_window;
  const normalizedAnnotations = activeAnnotations.map((ann) =>
    normalizeOverlayAnnotation(ann, annotOriginX, annotOriginY, annotDpr),
  );
  const spotlightAnnotations = normalizedAnnotations.filter((ann) => ann.kind === 'spotlight');
  const spotlightMaskId = `overlaySpotMask_${uid}`;

  return (
    <div
      className="computer-overlay-root"
      data-testid="computer-overlay-root"
      data-glow={glow}
      data-phase={overlay.phase || 'idle'}
      data-cursor-speed={(overlay.cursor_speed || 'guided').toLowerCase()}
    >
      {normalizedAnnotations.length > 0 && (
        <svg className="skydive-annotations-layer" data-testid="skydive-annotations-layer" aria-hidden="true">
          <defs>
            {normalizedAnnotations.map((ann, idx) =>
              ann.kind === 'arrow' ? (
                <marker
                  key={`arrow-${ann.id || idx}`}
                  id={`skydiveArrow_${uid}_${idx}`}
                  markerWidth="9"
                  markerHeight="9"
                  refX="8"
                  refY="4.5"
                  orient="auto"
                >
                  <path d="M0,0 L9,4.5 L0,9 Z" fill={ann.color} />
                </marker>
              ) : null,
            )}
            {spotlightAnnotations.length > 0 && (
              <mask id={spotlightMaskId}>
                <rect x="0" y="0" width="100%" height="100%" fill="#FFFFFF" />
                {spotlightAnnotations.map((ann, idx) => (
                  <rect
                    key={`spot-cut-${ann.id || idx}`}
                    x={ann.x}
                    y={ann.y}
                    width={ann.w}
                    height={ann.h}
                    rx={12}
                    fill="#000000"
                  />
                ))}
              </mask>
            )}
          </defs>
          {spotlightAnnotations.length > 0 && (
            <rect
              x="0"
              y="0"
              width="100%"
              height="100%"
              fill="rgba(4, 9, 20, 0.56)"
              mask={`url(#${spotlightMaskId})`}
            />
          )}
          {normalizedAnnotations.map((ann, idx) => {
            const key = ann.id || idx;
            if (ann.kind === 'spotlight') {
              return (
                <g key={key} data-annotation-kind="spotlight">
                  <rect
                    x={ann.x}
                    y={ann.y}
                    width={ann.w}
                    height={ann.h}
                    rx={12}
                    fill="rgba(56, 189, 248, 0.06)"
                    stroke={ann.color}
                    strokeWidth={2.5}
                  />
                  {ann.label && (
                    <>
                      <rect
                        x={ann.x}
                        y={Math.max(4, ann.y - 28)}
                        width={Math.max(44, ann.label.length * 6.8 + 18)}
                        height={22}
                        rx={11}
                        fill="rgba(9, 14, 26, 0.9)"
                        stroke="rgba(155, 227, 251, 0.42)"
                        strokeWidth={1}
                      />
                      <text x={ann.x + 9} y={Math.max(19, ann.y - 13)} fill="#F0F9FF" fontSize="11.5" fontWeight="600">
                        {ann.label}
                      </text>
                    </>
                  )}
                </g>
              );
            }
            if (ann.kind === 'circle') {
              const r = Math.max(16, Math.round(ann.w / 2));
              return (
                <g key={key} data-annotation-kind="circle">
                  <circle cx={ann.x} cy={ann.y} r={r} fill="rgba(56, 189, 248, 0.1)" stroke={ann.color} strokeWidth={2.5} />
                  {ann.label && (
                    <>
                      <rect
                        x={ann.x - Math.max(40, ann.label.length * 3.8 + 8)}
                        y={Math.max(4, ann.y - r - 28)}
                        width={Math.max(80, ann.label.length * 7.6 + 16)}
                        height={21}
                        rx={10.5}
                        fill="rgba(9, 14, 26, 0.88)"
                        stroke="rgba(155, 227, 251, 0.36)"
                        strokeWidth={1}
                      />
                      <text x={ann.x} y={Math.max(18, ann.y - r - 13)} fill="#F8FAFC" fontSize="11.5" fontWeight="600" textAnchor="middle">
                        {ann.label}
                      </text>
                    </>
                  )}
                </g>
              );
            }
            if (ann.kind === 'arrow') {
              return (
                <g key={key} data-annotation-kind="arrow">
                  <line
                    x1={ann.x}
                    y1={ann.y}
                    x2={ann.x2}
                    y2={ann.y2}
                    stroke={ann.color}
                    strokeWidth={2.5}
                    strokeLinecap="round"
                    markerEnd={`url(#skydiveArrow_${uid}_${idx})`}
                  />
                  {ann.label && (() => {
                    const pillW = Math.max(48, ann.label.length * 6.9 + 18);
                    const px = Math.max(8, ann.x - pillW * 0.15);
                    const py = Math.max(8, ann.y + 10);
                    return (
                      <>
                        <rect
                          x={px}
                          y={py}
                          width={pillW}
                          height={22}
                          rx={11}
                          fill="rgba(9, 14, 26, 0.9)"
                          stroke="rgba(155, 227, 251, 0.45)"
                          strokeWidth={1}
                        />
                        <text x={px + pillW / 2} y={py + 15} fill="#F8FAFC" fontSize="11.5" fontWeight="600" textAnchor="middle">
                          {ann.label}
                        </text>
                      </>
                    );
                  })()}
                </g>
              );
            }
            if (ann.kind === 'callout') {
              const hasExplicitTarget =
                (ann.x2 > 0 || ann.y2 > 0) && ann.x2 !== ann.x + 80 && ann.y2 !== ann.y;
              const pillW = Math.max(76, (ann.label || 'Note').length * 6.9 + 22);
              const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
              const rawTx = hasExplicitTarget ? ann.x2 : ann.x + 44;
              const rawTy = hasExplicitTarget ? ann.y2 : Math.max(28, ann.y - 38);
              const tx = Math.max(12, Math.min(vw - pillW - 12, rawTx));
              const ty = Math.max(24, rawTy);
              return (
                <g key={key} data-annotation-kind="callout">
                  <circle cx={ann.x} cy={ann.y} r={5} fill={ann.color} stroke="#FFFFFF" strokeWidth={1.5} />
                  <line x1={ann.x} y1={ann.y} x2={tx} y2={ty} stroke={ann.color} strokeWidth={2} />
                  <rect
                    x={tx}
                    y={ty - 13}
                    width={pillW}
                    height={26}
                    rx={13}
                    fill="rgba(9, 14, 26, 0.92)"
                    stroke="rgba(155, 227, 251, 0.5)"
                    strokeWidth={1.2}
                  />
                  <text x={tx + 11} y={ty + 4} fill="#F8FAFC" fontSize="12" fontWeight="600">
                    {ann.label || 'Note'}
                  </text>
                </g>
              );
            }
            if (ann.kind === 'step_badge') {
              const badgeNum = ann.stepNumber ?? idx + 1;
              return (
                <g key={key} data-annotation-kind="step_badge">
                  <circle cx={ann.x} cy={ann.y} r={14} fill="#2681F5" stroke="#9BE3FB" strokeWidth={2} />
                  <text x={ann.x} y={ann.y + 4.5} fill="#FFFFFF" fontSize="12.5" fontWeight="700" textAnchor="middle">
                    {badgeNum}
                  </text>
                  {ann.label && (
                    <>
                      <rect
                        x={ann.x + 20}
                        y={ann.y - 12}
                        width={Math.max(60, ann.label.length * 7.2 + 16)}
                        height={24}
                        rx={12}
                        fill="rgba(9, 14, 26, 0.9)"
                        stroke="rgba(155, 227, 251, 0.42)"
                        strokeWidth={1}
                      />
                      <text x={ann.x + 28} y={ann.y + 4} fill="#F0F9FF" fontSize="11.5" fontWeight="600">
                        {ann.label}
                      </text>
                    </>
                  )}
                </g>
              );
            }
            if (ann.kind === 'caption') {
              return (
                <text key={key} data-annotation-kind="caption" x={ann.x} y={ann.y} fill={ann.color} fontSize="13" fontWeight="700">
                  {ann.label}
                </text>
              );
            }
            return (
              <g key={key} data-annotation-kind="box">
                <rect x={ann.x} y={ann.y} width={ann.w} height={ann.h} rx={8} fill="rgba(56, 189, 248, 0.08)" stroke={ann.color} strokeWidth={2.5} />
                {ann.label && (
                  <>
                    <rect
                      x={ann.x}
                      y={Math.max(4, ann.y - 24)}
                      width={Math.max(58, ann.label.length * 7.1 + 14)}
                      height={20}
                      rx={10}
                      fill="rgba(9, 14, 26, 0.88)"
                    />
                    <text x={ann.x + 7} y={Math.max(17, ann.y - 10)} fill="#F8FAFC" fontSize="11.5" fontWeight="600">
                      {ann.label}
                    </text>
                  </>
                )}
              </g>
            );
          })}
        </svg>
      )}

      <div className="overlay-caption-anchor">
        {!deepDiveActive && !overlay.skydive_live && overlay.active && (
        <div className="computer-overlay-hud" data-testid="computer-overlay-hud">
        <span className="overlay-status-dot blue" />
        <strong>{botLabel || 'Gemini'}</strong>
        <span className="overlay-phase-tag" data-testid="computer-overlay-phase-label">
          {phaseLabel}
        </span>
        {(overlay.skydive_live || overlay.voice_hold_active) && (
          <span className="skydive-voice-wave" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        )}
        {overlay.active && (overlay.last_action_ms || overlay.last_capture_ms) ? (
          <span className="overlay-action-pill num-tabular" data-testid="overlay-skydive-telemetry">
            {overlay.stream_fps && overlay.stream_fps > 0
              ? `${Math.round(overlay.stream_fps)} FPS`
              : 'Live'}
            {` · ${overlay.last_action_ms || overlay.last_capture_ms}ms`}
            {overlay.active_gear ? ` · ${overlay.active_gear}` : ''}
          </span>
        ) : null}
        {overlay.live_transcript && (
          <span className="overlay-window-pill" data-testid="overlay-live-transcript">
            {overlay.live_transcript}
          </span>
        )}
        {overlay.uipi_blocked && (
          <span className="overlay-uipi-badge" data-testid="overlay-uipi-badge">
            UIPI Blocked
          </span>
        )}
        {(overlay.verification_mode || overlay.verification_ok === true) && (
          <span
            className={`overlay-verify-mode ${overlay.verification_ok === true ? 'is-ok' : ''}`}
            data-testid="overlay-verification-badge"
          >
            {overlay.verification_ok === true
              ? overlay.verification_mode
                ? `Verified · ${overlay.verification_mode.toUpperCase() === 'VISION' ? 'Vision' : overlay.verification_mode.toUpperCase()}`
                : 'Verified'
              : overlay.verification_mode?.toUpperCase() === 'VISION'
                ? 'Vision'
                : (overlay.verification_mode || 'UIA').toUpperCase()}
          </span>
        )}
        {overlay.phase === 'verifying' && overlay.verification_ok !== true && (
          <span className="overlay-action-pill">Verifying</span>
        )}
        {actionBadge && <span className="overlay-action-pill">{actionBadge}</span>}
        {windowTitle && (
          <span className="overlay-window-pill">{windowTitle}</span>
        )}
        {overlay.verification_ok === true && (
          <span className="overlay-verify-ok">Verified Readback</span>
        )}
        {overlay.verification_ok === false && (
          <span className="overlay-verify-fail">Verification Retry</span>
        )}
        <span className="overlay-action-pill">Esc × 2 to abort</span>
        </div>

        )}
        {showCaption && rawCaption && (
          <div role="status"
            className={`overlay-timed-caption tone-${(rawCaption.tone || 'info').toLowerCase()}`}
            data-testid="overlay-timed-caption"
            data-duration-ms={captionDurationMs}
          >
            <span className="overlay-caption-shimmer" aria-hidden="true" />
            <span className="overlay-caption-text">{rawCaption.text}</span>
          </div>
        )}
      </div>

      {showClick && (
        <span key={overlay.click_at_ms ?? overlay.updated_at}
          className="cursor-click-ripple" data-testid="cursor-click-ripple" aria-hidden="true"
          style={{ left: cssX, top: cssY }}
        />
      )}
    </div>
  );
};

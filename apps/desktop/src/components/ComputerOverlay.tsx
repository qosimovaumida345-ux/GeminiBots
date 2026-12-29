import React, { useEffect, useId, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { ComputerAnnotation, OverlayCaption } from '../lib/runtime';
import { detectRuntimeConnection } from '../lib/runtime';
import { isTauriDesktop } from '../lib/platform';
import { playAgentClickSfx } from '../lib/overlaySfx';

export interface AgentCursorEntry {
  agent_id: string;
  agent_name: string;
  color: string;
  x: number;
  y: number;
  action: string;
  click_at_ms?: number;
  label?: string;
  updated_at_ms?: number;
}

const SKYDIVE_AGENT_CURSOR_PATH =
  'M 1.3 7.5 C -0.2 3.1 2.8 -0.4 7.2 1.2 L 22.6 6.8 C 27.0 8.4 26.8 13.6 22.2 14.9 C 18.4 16.0 15.8 18.8 14.6 22.8 C 13.3 27.3 8.1 27.4 6.6 23.0 Z';

export function resolveAgentCursorColor(agentName?: string): string {
  const lower = (agentName || '').trim().toLowerCase();
  if (lower.includes('spark')) return '#00E5A0';
  if (lower.includes('planner') || lower.includes('koordinator') || lower.includes('coord')) return '#8B5CF6';
  if (lower.includes('executor') || lower.includes('builder')) return '#3B82F6';
  if (lower.includes('reviewer') || lower.includes('qa')) return '#F59E0B';
  if (lower.includes('researcher')) return '#EC4899';
  if (lower.includes('releaser')) return '#14B8A6';
  if (lower.includes('deepdive') || lower.includes('skydive')) return '#10B981';
  const palette = ['#06B6D4', '#F97316', '#A855F7', '#22C55E', '#EF4444', '#EAB308', '#6366F1', '#EC4899'];
  let hash = 2166136261;
  for (let i = 0; i < lower.length; i += 1) {
    hash ^= lower.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return palette[hash % palette.length];
}

function isLightAccentColor(color: string): boolean {
  const hex = color.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return false;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  // Relative sRGB luminance approximation; mint (#00E5A0 ~0.60), green (#22C55E), amber (#F59E0B), and yellow (#EAB308) read sharper with dark ink.
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.52;
}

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
  agent_cursors?: AgentCursorEntry[];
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
  if (params.get('ma_demo') === '1') {
    const nowMs = Date.now();
    return {
      active: true,
      phase: 'executing',
      glow_mode: 'none',
      mon_x: 0,
      mon_y: 0,
      mon_scale: 1,
      agent_cursors: [
        {
          agent_id: 'spark',
          agent_name: 'Spark',
          color: resolveAgentCursorColor('Spark'),
          x: 200,
          y: 220,
          action: 'click',
          click_at_ms: nowMs,
          label: 'Opening Chrome',
          updated_at_ms: nowMs,
        },
        {
          agent_id: 'executor',
          agent_name: 'Executor',
          color: resolveAgentCursorColor('Executor'),
          x: 420,
          y: 350,
          action: 'type',
          click_at_ms: 0,
          label: 'Editing code',
          updated_at_ms: nowMs,
        },
        {
          agent_id: 'reviewer',
          agent_name: 'Reviewer',
          color: resolveAgentCursorColor('Reviewer'),
          x: 610,
          y: 200,
          action: 'move',
          click_at_ms: 0,
          label: 'Checking tests',
          updated_at_ms: nowMs,
        },
      ],
    };
  }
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
  const seenClickKeysRef = useRef<Set<string>>(new Set());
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
  const activeAgentCursors = !deepDiveActive && Array.isArray(overlay.agent_cursors)
    ? overlay.agent_cursors.filter(
        (c) =>
          c &&
          Number.isFinite(c.x) &&
          Number.isFinite(c.y) &&
          (!c.updated_at_ms || nowTickMs - c.updated_at_ms <= 10000),
      )
    : [];
  const isOverlayVisible =
    !deepDiveActive &&
    (Boolean(overlay.active) ||
      showCaption ||
      activeAnnotations.length > 0 ||
      showClick ||
      activeAgentCursors.length > 0);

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

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (new URLSearchParams(window.location.search).get('ma_demo') !== '1') return;
    let settleId: number | null = null;
    const intervalId = window.setInterval(() => {
      const ts = Date.now();
      setNowTickMs(ts);
      setOverlay((prev) => ({
        ...prev,
        agent_cursors: (prev.agent_cursors || []).map((c, idx) => ({
          ...c,
          updated_at_ms: ts,
          click_at_ms: idx === 0 ? ts : c.click_at_ms,
        })),
      }));
      if (settleId !== null) window.clearTimeout(settleId);
      settleId = window.setTimeout(() => setNowTickMs(Date.now()), 620);
    }, 1800);
    return () => {
      window.clearInterval(intervalId);
      if (settleId !== null) window.clearTimeout(settleId);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || deepDiveActive) return;
    if (new URLSearchParams(window.location.search).get('ma_demo') === '1') return;
    const seen = seenClickKeysRef.current;
    if (seen.size > 120) seen.clear();
    const now = Date.now();
    if (showClick && typeof overlay.click_at_ms === 'number' && overlay.click_at_ms > 0) {
      const key = `legacy:${overlay.click_at_ms}`;
      if (!seen.has(key) && now - overlay.click_at_ms < 600) {
        seen.add(key);
        const a = (overlay.cursor_action || 'click').toLowerCase();
        playAgentClickSfx(
          a === 'double_click' ? 'double_click' : a === 'right_click' ? 'right_click' : 'click',
        );
      }
    }
    for (const c of activeAgentCursors) {
      if (typeof c.click_at_ms === 'number' && c.click_at_ms > 0 && now - c.click_at_ms < 600) {
        const key = `${c.agent_id || c.agent_name}:${c.click_at_ms}`;
        if (!seen.has(key)) {
          seen.add(key);
          const a = (c.action || 'click').toLowerCase();
          playAgentClickSfx(
            a === 'double_click' ? 'double_click' : a === 'right_click' ? 'right_click' : 'click',
          );
        }
      }
    }
  }, [activeAgentCursors, deepDiveActive, overlay.click_at_ms, overlay.cursor_action, showClick]);

  if (!isOverlayVisible) {
    return null;
  }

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

      {activeAgentCursors.map((c) => {
        const px = snapZero((c.x - annotOriginX) / annotDpr);
        const py = snapZero((c.y - annotOriginY) / annotDpr);
        const color = c.color || resolveAgentCursorColor(c.agent_name);
        const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
        const flipLeft = px > vw - 180;
        const badgeTextColor = isLightAccentColor(color) ? '#052018' : '#ffffff';
        const clickFresh =
          typeof c.click_at_ms === 'number' &&
          c.click_at_ms > 0 &&
          nowTickMs - c.click_at_ms < 600;
        return (
          <div
            key={c.agent_id || c.agent_name}
            className="dd-multi-agent-pointer"
            data-testid="multi-agent-cursor"
            data-agent-name={c.agent_name}
            data-agent-color={color}
            style={{
              transform: `translate3d(${px}px, ${py}px, 0)`,
            }}
            aria-hidden="true"
          >
            {clickFresh && (
              <>
                <span
                  key={`${c.click_at_ms}-spot`}
                  className="dd-multi-agent-spotlight"
                  style={{
                    borderColor: color,
                    boxShadow: `0 0 0 2px ${color}33, 0 0 18px ${color}55`,
                  }}
                />
                <span
                  key={c.click_at_ms}
                  className="dd-multi-agent-ripple"
                  style={{ borderColor: color }}
                />
                <span
                  key={`${c.click_at_ms}-outer`}
                  className="dd-multi-agent-ripple is-outer"
                  style={{ borderColor: color }}
                />
              </>
            )}
            <svg
              className={`dd-multi-agent-svg ${clickFresh ? 'is-pressed' : ''}`}
              width="30"
              height="30"
              viewBox="-4 -4 34 34"
              fill="none"
            >
              <path
                d={SKYDIVE_AGENT_CURSOR_PATH}
                fill={color}
                stroke="#ffffff"
                strokeWidth="2.4"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </svg>
            <div
              className={`dd-multi-agent-tag ${flipLeft ? 'is-flip-left' : ''}`}
              style={{
                background: color,
                color: badgeTextColor,
                boxShadow: `0 4px 14px ${color}55, 0 0 0 1px rgba(255,255,255,0.82)`,
              }}
            >
              <strong>{c.agent_name}</strong>
              {c.label && <span>{c.label}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
};

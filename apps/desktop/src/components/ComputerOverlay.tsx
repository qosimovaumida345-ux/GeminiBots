import React, { useEffect, useId, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { ComputerAnnotation } from '../lib/runtime';
import { SkydiveEmblem } from './SkydiveEmblem';

export interface ComputerOverlayState {
  active?: boolean;
  phase?: 'idle' | 'planning' | 'executing' | 'verifying' | 'error' | string;
  glow_mode?: 'none' | 'blue' | string;
  cursor_speed?: 'instant' | 'guided' | string;
  paused_by_user_takeover?: boolean;
  skydive_live?: boolean;
  stream_fps?: number;
  last_capture_ms?: number;
  last_action_ms?: number;
  active_gear?: string;
  speculative_target_x?: number | null;
  speculative_target_y?: number | null;
  live_transcript?: string | null;
  voice_hold_active?: boolean;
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

const INITIAL_COMET_STYLE: React.CSSProperties = { opacity: 0 };

export const OVERLAY_CURSOR_SPECS = {
  svgSizePx: 31.2,
  viewBox: '0 0 32 32',
  tipOffsetPx: -1,
  rimStrokeWidth: 2.16,
  rippleSizePx: 33.6,
  rippleOffsetPx: -16.8,
  tagFontSizePx: 13.2,
  tagPadding: '2.4px 9.6px',
  tagMarginTopPx: 16.8,
  containerGapPx: 4.8,
  pressDipScale: 0.88,
  pressDipMs: 110,
} as const;

const COMET_NODE_COUNT = 4;

function isClickCursorAction(action?: string): boolean {
  const a = (action || '').toLowerCase();
  return a === 'click' || a === 'double_click' || a === 'right_click';
}

function isTypingCursorAction(action?: string): boolean {
  const a = (action || '').toLowerCase();
  return a === 'type' || a === 'type_text' || a === 'set_text';
}

function snapZero(n: number): number {
  const rounded = Math.round(n);
  return rounded === 0 ? 0 : rounded;
}

function buildClickSignature(st: ComputerOverlayState, deviceScale = 1): string {
  if (!isClickCursorAction(st.cursor_action)) return '';
  const { cssX, cssY, showCursor } = computeOverlayCursorPosition(st, deviceScale);
  if (!showCursor) return '';
  const stamp = st.updated_at ? String(st.updated_at) : 'no-ts';
  return `${stamp}|${(st.cursor_action || '').toLowerCase()}|${cssX},${cssY}`;
}

function isReducedMotionPreferred(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  const domReduced = document.documentElement.getAttribute('data-reduced-motion') === 'true';
  const mqReduced =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return domReduced || mqReduced;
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
  const rawX = overlay.relative_cursor_x ?? overlay.screen_cursor_x ?? overlay.cursor_x;
  const rawY = overlay.relative_cursor_y ?? overlay.screen_cursor_y ?? overlay.cursor_y;
  const hasNumericCoords =
    typeof rawX === 'number' &&
    Number.isFinite(rawX) &&
    typeof rawY === 'number' &&
    Number.isFinite(rawY);
  const originX = overlay.mon_x ?? overlay.monitor_origin_x ?? overlay.origin_x ?? 0;
  const originY = overlay.mon_y ?? overlay.monitor_origin_y ?? overlay.origin_y ?? 0;
  const adjX = hasNumericCoords ? (hasRelative ? rawX : hasScreenCoords ? rawX - originX : rawX) : 0;
  const adjY = hasNumericCoords ? (hasRelative ? rawY : hasScreenCoords ? rawY - originY : rawY) : 0;
  const cssX = hasRelative || hasScreenCoords ? adjX / scale : adjX;
  const cssY = hasRelative || hasScreenCoords ? adjY / scale : adjY;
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
  const gradId = `overlayCursorGrad_${uid}`;
  const specId = `overlayCursorSpec_${uid}`;

  const [overlay, setOverlay] = useState<ComputerOverlayState>(() =>
    readInitialOverlayState(initialState),
  );
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => isReducedMotionPreferred());
  const [clickBurst, setClickBurst] = useState<{ seq: number; sig: string } | null>(() => {
    const init = readInitialOverlayState(initialState);
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const sig = buildClickSignature(init, dpr);
    return sig ? { seq: 1, sig } : null;
  });

  const cursorRef = useRef<HTMLDivElement | null>(null);
  const pointerSvgRef = useRef<SVGSVGElement | null>(null);
  const trailRefs = useRef<Array<HTMLSpanElement | null>>([]);

  const lastClickSigRef = useRef<string>(clickBurst?.sig || '');
  const clickSeqCounterRef = useRef<number>(clickBurst ? 1 : 0);
  const pressUntilRef = useRef<number>(0);
  const initialTransformRef = useRef<string | null>(null);

  const springRef = useRef({
    initialized: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    targetX: 0,
    targetY: 0,
    tiltDeg: 0,
    pressScale: 1,
    reducedMotion: false,
    trail: Array.from({ length: COMET_NODE_COUNT }, () => ({ x: 0, y: 0 })),
  });

  useEffect(() => {
    document.documentElement.classList.add('overlay-window-mode');
    document.body.classList.add('overlay-window-mode');

    const syncReduced = () => {
      const next = isReducedMotionPreferred();
      springRef.current.reducedMotion = next;
      setReducedMotion(next);
    };
    syncReduced();
    const obs = new MutationObserver(syncReduced);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-reduced-motion'],
    });
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    if (mq) {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', syncReduced);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(syncReduced);
      }
    }

    const applyIncomingState = (incoming: ComputerOverlayState) => {
      const normalized: ComputerOverlayState = {
        ...incoming,
        glow_mode: normalizeOverlayGlow(incoming),
      };
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const nextSig = buildClickSignature(normalized, dpr);
      if (nextSig && nextSig !== lastClickSigRef.current) {
        lastClickSigRef.current = nextSig;
        clickSeqCounterRef.current += 1;
        const seq = clickSeqCounterRef.current;
        if (!springRef.current.reducedMotion && typeof performance !== 'undefined') {
          pressUntilRef.current = performance.now() + OVERLAY_CURSOR_SPECS.pressDipMs;
        }
        setClickBurst({ seq, sig: nextSig });
      } else if (!isClickCursorAction(normalized.cursor_action)) {
        lastClickSigRef.current = '';
        setClickBurst(null);
      }
      setOverlay(normalized);
    };

    let unlistenState: (() => void) | undefined;
    let unlistenUpdate: (() => void) | undefined;
    (async () => {
      try {
        unlistenState = await listen<ComputerOverlayState>('computer-overlay-state', (ev) => {
          if (ev.payload) applyIncomingState(ev.payload);
        });
        unlistenUpdate = await listen<ComputerOverlayState>('computer-overlay-update', (ev) => {
          if (ev.payload) applyIncomingState(ev.payload);
        });
      } catch {
        // Non-Tauri browser preview
      }
    })();

    const onWindowMessage = (e: MessageEvent) => {
      if (e.data && e.data.type === 'computer-overlay-state' && e.data.payload) {
        applyIncomingState(e.data.payload as ComputerOverlayState);
      }
    };
    window.addEventListener('message', onWindowMessage);

    return () => {
      obs.disconnect();
      if (mq) {
        if (typeof mq.removeEventListener === 'function') {
          mq.removeEventListener('change', syncReduced);
        } else if (typeof mq.removeListener === 'function') {
          mq.removeListener(syncReduced);
        }
      }
      unlistenState?.();
      unlistenUpdate?.();
      window.removeEventListener('message', onWindowMessage);
    };
  }, []);

  const glow = normalizeOverlayGlow(overlay);
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const { cssX, cssY, showCursor } = computeOverlayCursorPosition(overlay, dpr);
  const isOverlayVisible = glow !== 'none' || Boolean(overlay.active);

  if (!isOverlayVisible || !showCursor) {
    initialTransformRef.current = null;
    springRef.current.initialized = false;
  } else {
    springRef.current.targetX = cssX;
    springRef.current.targetY = cssY;
    if (!springRef.current.initialized) {
      springRef.current.initialized = true;
      springRef.current.x = cssX;
      springRef.current.y = cssY;
      springRef.current.vx = 0;
      springRef.current.vy = 0;
      springRef.current.tiltDeg = 0;
      springRef.current.pressScale = 1;
      for (let i = 0; i < COMET_NODE_COUNT; i++) {
        springRef.current.trail[i].x = cssX;
        springRef.current.trail[i].y = cssY;
      }
      initialTransformRef.current = `translate3d(${cssX}px, ${cssY}px, 0)`;
    }
  }

  useEffect(() => {
    if (!isOverlayVisible || !showCursor) return;

    if (reducedMotion || isReducedMotionPreferred()) {
      const sp = springRef.current;
      sp.reducedMotion = true;
      sp.x = cssX;
      sp.y = cssY;
      sp.targetX = cssX;
      sp.targetY = cssY;
      sp.vx = 0;
      sp.vy = 0;
      sp.tiltDeg = 0;
      sp.pressScale = 1;
      for (let i = 0; i < COMET_NODE_COUNT; i++) {
        sp.trail[i].x = cssX;
        sp.trail[i].y = cssY;
      }
      initialTransformRef.current = `translate3d(${cssX}px, ${cssY}px, 0)`;
      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${cssX}px, ${cssY}px, 0)`;
      }
      if (pointerSvgRef.current) {
        pointerSvgRef.current.style.transform = 'rotate(0deg) scale(1)';
      }
      for (let i = 0; i < COMET_NODE_COUNT; i++) {
        const node = trailRefs.current[i];
        if (node) node.style.opacity = '0';
      }
      return;
    }

    springRef.current.reducedMotion = false;
  }, [isOverlayVisible, showCursor, cssX, cssY, reducedMotion]);

  useEffect(() => {
    if (!isOverlayVisible || !showCursor || reducedMotion || isReducedMotionPreferred()) {
      return;
    }

    let rafId = 0;
    let prevMs = performance.now();

    const step = (nowMs: number) => {
      const rawDt = Math.min(0.033, Math.max(0.001, (nowMs - prevMs) / 1000));
      prevMs = nowMs;
      const sp = springRef.current;

      if (sp.reducedMotion) {
        sp.x = sp.targetX;
        sp.y = sp.targetY;
        sp.vx = 0;
        sp.vy = 0;
        if (cursorRef.current) {
          cursorRef.current.style.transform = `translate3d(${snapZero(sp.targetX)}px, ${snapZero(sp.targetY)}px, 0)`;
        }
        if (pointerSvgRef.current) {
          pointerSvgRef.current.style.transform = 'rotate(0deg) scale(1)';
        }
        for (let i = 0; i < COMET_NODE_COUNT; i++) {
          const node = trailRefs.current[i];
          if (node) node.style.opacity = '0';
        }
        return;
      }

      // Critically-damped spring (zeta = 1.0, omega = 28 rad/s -> k = 784, c = 56)
      const stiffness = 784;
      const damping = 56;
      const subSteps = Math.max(1, Math.ceil(rawDt / 0.008));
      const h = rawDt / subSteps;
      for (let s = 0; s < subSteps; s++) {
        const ax = (sp.targetX - sp.x) * stiffness - sp.vx * damping;
        const ay = (sp.targetY - sp.y) * stiffness - sp.vy * damping;
        sp.vx += ax * h;
        sp.vy += ay * h;
        sp.x += sp.vx * h;
        sp.y += sp.vy * h;
      }

      const distSq = (sp.targetX - sp.x) ** 2 + (sp.targetY - sp.y) ** 2;
      const velSq = sp.vx ** 2 + sp.vy ** 2;
      if (distSq < 0.04 && velSq < 4) {
        sp.x = sp.targetX;
        sp.y = sp.targetY;
        sp.vx = 0;
        sp.vy = 0;
      }

      const frameVx = sp.vx / 60;
      const desiredTilt = Math.max(-6, Math.min(6, frameVx * 0.08));
      const tiltLerp = 1 - Math.exp(-rawDt * 18);
      sp.tiltDeg += (desiredTilt - sp.tiltDeg) * tiltLerp;
      if (Math.abs(sp.tiltDeg) < 0.02 && Math.abs(desiredTilt) < 0.02) {
        sp.tiltDeg = 0;
      }

      const pressActive = nowMs < pressUntilRef.current;
      const desiredPressScale = pressActive ? OVERLAY_CURSOR_SPECS.pressDipScale : 1;
      const pressLerp = 1 - Math.exp(-rawDt * (pressActive ? 42 : 24));
      sp.pressScale += (desiredPressScale - sp.pressScale) * pressLerp;
      if (!pressActive && Math.abs(1 - sp.pressScale) < 0.002) {
        sp.pressScale = 1;
      }

      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${sp.x.toFixed(2)}px, ${sp.y.toFixed(2)}px, 0)`;
      }
      if (pointerSvgRef.current) {
        pointerSvgRef.current.style.transform = `rotate(${sp.tiltDeg.toFixed(2)}deg) scale(${sp.pressScale.toFixed(3)})`;
      }

      // Fading blue comet halo trail behind pointer tip
      const speed = Math.hypot(sp.vx, sp.vy);
      const speedAlpha = Math.min(1, Math.max(0, (speed - 25) / 520));
      let leadX = sp.x;
      let leadY = sp.y;
      for (let i = 0; i < COMET_NODE_COUNT; i++) {
        const pt = sp.trail[i];
        const followRate = 1 - Math.exp(-rawDt * (24 - i * 4));
        pt.x += (leadX - pt.x) * followRate;
        pt.y += (leadY - pt.y) * followRate;
        leadX = pt.x;
        leadY = pt.y;
        const node = trailRefs.current[i];
        if (node) {
          const weight = (1 - i / COMET_NODE_COUNT) * 0.52;
          const nodeAlpha = speedAlpha * weight;
          const scale = 1.15 - i * 0.18;
          node.style.opacity = nodeAlpha < 0.01 ? '0' : nodeAlpha.toFixed(3);
          node.style.transform = `translate3d(${(pt.x - 10).toFixed(2)}px, ${(pt.y - 10).toFixed(2)}px, 0) scale(${scale.toFixed(2)})`;
        }
      }

      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [isOverlayVisible, showCursor, reducedMotion]);

  if (!isOverlayVisible) {
    return null;
  }

  const isClick = isClickCursorAction(overlay.cursor_action);
  const isTyping = isTypingCursorAction(overlay.cursor_action);
  const phaseLabel = getOverlayPhaseLabel(overlay.phase);
  const botLabel = overlay.active_bot_name || overlay.active_bot;
  const actionBadge = overlay.action_badge || overlay.action_summary;
  const windowTitle = overlay.active_window_title || overlay.target_window;
  const cursorStyle: React.CSSProperties = {
    transform: reducedMotion
      ? `translate3d(${cssX}px, ${cssY}px, 0)`
      : initialTransformRef.current || `translate3d(${cssX}px, ${cssY}px, 0)`,
  };

  const annotDpr =
    overlay.mon_scale && overlay.mon_scale > 0
      ? overlay.mon_scale
      : typeof window !== 'undefined'
        ? window.devicePixelRatio || 1
        : 1;
  const annotOriginX = overlay.mon_x ?? overlay.monitor_origin_x ?? overlay.origin_x ?? 0;
  const annotOriginY = overlay.mon_y ?? overlay.monitor_origin_y ?? overlay.origin_y ?? 0;
  const annotations = Array.isArray(overlay.annotations) ? overlay.annotations : [];

  return (
    <div
      className="computer-overlay-root glow-blue"
      data-testid="computer-overlay-root"
      data-glow="blue"
      data-phase={overlay.phase || 'idle'}
    >
      <div
        className="computer-overlay-edge-frame"
        data-testid="computer-overlay-edge-frame"
      />

      {annotations.length > 0 && (
        <svg className="skydive-annotations-layer" data-testid="skydive-annotations-layer" aria-hidden="true">
          <defs>
            <marker id={`skydiveArrow_${uid}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M0,0 L8,4 L0,8 Z" fill="#00F0FF" />
            </marker>
          </defs>
          {annotations.map((ann, idx) => {
            const x = Math.round((ann.x - annotOriginX) / annotDpr);
            const y = Math.round((ann.y - annotOriginY) / annotDpr);
            const stroke = ann.color || '#00F0FF';
            const shape = (ann.shape || 'box').toLowerCase();
            if (shape === 'circle') {
              const r = Math.max(16, Math.round((ann.width || 48) / (2 * annotDpr)));
              return (
                <g key={ann.id || idx}>
                  <circle cx={x} cy={y} r={r} fill="rgba(0, 240, 255, 0.1)" stroke={stroke} strokeWidth={2.5} />
                  {ann.label && (
                    <text x={x} y={y - r - 8} fill="#F8FAFC" fontSize="12" fontWeight="600" textAnchor="middle">
                      {ann.label}
                    </text>
                  )}
                </g>
              );
            }
            if (shape === 'arrow') {
              const x2 = Math.round(((ann.to_x ?? ann.x + 80) - annotOriginX) / annotDpr);
              const y2 = Math.round(((ann.to_y ?? ann.y) - annotOriginY) / annotDpr);
              return (
                <g key={ann.id || idx}>
                  <line
                    x1={x}
                    y1={y}
                    x2={x2}
                    y2={y2}
                    stroke={stroke}
                    strokeWidth={2.5}
                    markerEnd={`url(#skydiveArrow_${uid})`}
                  />
                  {ann.label && (
                    <text x={x} y={y - 8} fill="#F8FAFC" fontSize="12" fontWeight="600">
                      {ann.label}
                    </text>
                  )}
                </g>
              );
            }
            if (shape === 'caption') {
              return (
                <text key={ann.id || idx} x={x} y={y} fill={stroke} fontSize="13" fontWeight="700">
                  {ann.label || ''}
                </text>
              );
            }
            const w = Math.max(24, Math.round((ann.width || 120) / annotDpr));
            const h = Math.max(20, Math.round((ann.height || 44) / annotDpr));
            return (
              <g key={ann.id || idx}>
                <rect x={x} y={y} width={w} height={h} rx={8} fill="rgba(0, 240, 255, 0.08)" stroke={stroke} strokeWidth={2.5} />
                {ann.label && (
                  <text x={x} y={y - 6} fill="#F8FAFC" fontSize="12" fontWeight="600">
                    {ann.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}

      <div className="computer-overlay-hud" data-testid="computer-overlay-hud">
        <SkydiveEmblem
          size={22}
          active
          animated={!isReducedMotionPreferred()}
          className="overlay-skydive-emblem"
        />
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
        {(overlay.skydive_live || overlay.active_gear || overlay.last_action_ms || overlay.last_capture_ms) && (
          <span className="overlay-action-pill num-tabular" data-testid="overlay-skydive-telemetry">
            {overlay.stream_fps && overlay.stream_fps > 0
              ? `${Math.round(overlay.stream_fps)} FPS`
              : 'Live'}
            {(overlay.last_action_ms || overlay.last_capture_ms)
              ? ` · ${overlay.last_action_ms || overlay.last_capture_ms}ms`
              : ''}
            {overlay.active_gear ? ` · ${overlay.active_gear}` : ''}
          </span>
        )}
        {overlay.live_transcript && (
          <span className="overlay-window-pill" data-testid="overlay-live-transcript">
            {overlay.live_transcript}
          </span>
        )}
        {overlay.paused_by_user_takeover && (
          <span className="overlay-verify-fail" data-testid="overlay-takeover-badge">
            Paused — Mouse Takeover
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

      {typeof overlay.speculative_target_x === 'number' &&
        typeof overlay.speculative_target_y === 'number' && (
          <div
            className="skydive-speculative-ring"
            data-testid="skydive-speculative-ring"
            aria-hidden="true"
            style={{
              transform: `translate3d(${Math.round(
                (overlay.speculative_target_x - (overlay.mon_x || 0)) / (overlay.mon_scale || 1),
              )}px, ${Math.round(
                (overlay.speculative_target_y - (overlay.mon_y || 0)) / (overlay.mon_scale || 1),
              )}px, 0)`,
            }}
          />
        )}

      {showCursor && (
        <div className="cursor-comet-layer" aria-hidden="true">
          {Array.from({ length: COMET_NODE_COUNT }, (_, idx) => (
            <span
              key={idx}
              ref={(el) => {
                trailRefs.current[idx] = el;
              }}
              className="cursor-comet-node"
              style={INITIAL_COMET_STYLE}
            />
          ))}
        </div>
      )}

      {showCursor && (
        <div
          ref={cursorRef}
          className={`computer-overlay-cursor ${isClick ? 'is-clicking' : ''} ${isTyping ? 'is-typing' : ''}`}
          data-testid="computer-overlay-cursor"
          style={cursorStyle}
        >
          <span className="skydive-cursor-halo" aria-hidden="true" />
          {clickBurst && (
            <>
              <span
                key={`outer-${clickBurst.seq}`}
                className="cursor-click-ripple"
                data-testid="cursor-click-ripple"
                data-click-seq={clickBurst.seq}
              />
              <span
                key={`inner-${clickBurst.seq}`}
                className="cursor-click-ripple-secondary"
                aria-hidden="true"
              />
            </>
          )}
          <svg
            ref={pointerSvgRef}
            width={OVERLAY_CURSOR_SPECS.svgSizePx}
            height={OVERLAY_CURSOR_SPECS.svgSizePx}
            viewBox={OVERLAY_CURSOR_SPECS.viewBox}
            className="cursor-pointer-svg"
            shapeRendering="geometricPrecision"
          >
            <defs>
              <linearGradient id={gradId} x1="8%" y1="6%" x2="92%" y2="94%">
                <stop offset="0%" stopColor="#93C5FD" />
                <stop offset="52%" stopColor="#3B82F6" />
                <stop offset="100%" stopColor="#1D4ED8" />
              </linearGradient>
              <linearGradient id={specId} x1="0%" y1="0%" x2="80%" y2="85%">
                <stop offset="0%" stopColor="rgba(255, 255, 255, 0.44)" />
                <stop offset="55%" stopColor="rgba(255, 255, 255, 0.12)" />
                <stop offset="100%" stopColor="rgba(255, 255, 255, 0)" />
              </linearGradient>
            </defs>
            <path
              d="M1 1 L22.8 13.4 L13.1 16.0 L9.4 25.4 Z"
              fill={`url(#${gradId})`}
              stroke="#FFFFFF"
              strokeWidth={OVERLAY_CURSOR_SPECS.rimStrokeWidth}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            <path
              d="M2.9 2.9 L19.6 12.6 L12.1 14.5 L9.7 20.8 Z"
              fill={`url(#${specId})`}
              stroke="rgba(255, 255, 255, 0.34)"
              strokeWidth="0.7"
              strokeLinejoin="round"
            />
          </svg>
          <span className="cursor-bot-tag" data-testid="cursor-bot-tag">
            <span className="cursor-tag-dot" aria-hidden="true" />
            <span key={overlay.cursor_action || 'default'} className="cursor-tag-label">
              {botLabel || 'Bot'}
              {overlay.cursor_action ? ` · ${overlay.cursor_action}` : ''}
            </span>
          </span>
        </div>
      )}
    </div>
  );
};

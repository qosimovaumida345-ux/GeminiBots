import React, { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { SkydiveEmblem } from './SkydiveEmblem';
import {
  computeBoxRect,
  computeCaptionLayout,
  computeLabelLayout,
  computeLineRect,
  computeTargetlessRegion,
  inside,
  normToPxX,
  normToPxY,
  physicalToMonitorNorm,
  toLogicalViewport,
  type MonitorBounds,
  type OrbState,
  type OverlayAnnotationKind,
  type OverlayRegion,
} from '../lib/opensky';
import {
  isFreshClickPulse,
  resolveOrbStatusLabel,
  sanitizeDeepDiveDisplayText,
  type DeepDiveAnnotation,
  type DeepDiveOverlayPayload,
} from '../lib/deepDive';
import '../styles/openskyOverlay.css';
import '../styles/deepDive.css';

const VALID_REGIONS = new Set<OverlayRegion>(['top', 'middle', 'bottom', 'left', 'right']);
const VALID_KINDS = new Set<OverlayAnnotationKind>(['answer', 'label', 'box', 'line']);
const VALID_ORB_STATES = new Set<OrbState>(['idle', 'listening', 'model', 'action']);

function toRegion(raw?: string | null): OverlayRegion {
  if (raw && VALID_REGIONS.has(raw as OverlayRegion)) return raw as OverlayRegion;
  return 'top';
}

function toKind(raw?: string | null, fallback: OverlayAnnotationKind = 'answer'): OverlayAnnotationKind {
  if (raw && VALID_KINDS.has(raw as OverlayAnnotationKind)) return raw as OverlayAnnotationKind;
  return fallback;
}

function toOrbState(raw?: string | null): OrbState {
  if (raw && VALID_ORB_STATES.has(raw as OrbState)) return raw as OrbState;
  return 'idle';
}

function parseFiniteNum(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function estimateTextBox(text: string, maxWidth = 460, fontSize = 16): { width: number; height: number } {
  const safeMax = Math.max(120, maxWidth);
  const avgCharW = fontSize * 0.56;
  const lines = text.split('\n');
  let maxLineW = 0;
  let totalLines = 0;
  for (const line of lines) {
    const lineW = Math.max(1, Array.from(line).length) * avgCharW + 24;
    const wrapped = Math.max(1, Math.ceil(lineW / safeMax));
    totalLines += wrapped;
    maxLineW = Math.max(maxLineW, Math.min(safeMax, lineW));
  }
  return {
    width: Math.min(safeMax, Math.max(72, Math.ceil(maxLineW))),
    height: Math.max(30, Math.ceil(totalLines * fontSize * 1.44 + 14)),
  };
}

function parseLegacyInkPayload(raw: unknown): DeepDiveOverlayPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as {
    text?: string;
    xy?: [number, number];
    follow?: boolean;
    pulse?: boolean;
    click_at_ms?: number | null;
  };
  const normX = Array.isArray(r.xy) && Number.isFinite(r.xy[0]) ? r.xy[0] * 10 : 500;
  const normY = Array.isArray(r.xy) && Number.isFinite(r.xy[1]) ? r.xy[1] * 10 : 120;
  const text = typeof r.text === 'string' ? r.text : '';
  return {
    text,
    x: normX,
    y: normY,
    xy: r.xy,
    orb: Boolean(r.follow || r.pulse),
    orb_state: r.follow ? 'action' : 'idle',
    follow: Boolean(r.follow),
    pulse: Boolean(r.pulse),
    click_at_ms: typeof r.click_at_ms === 'number' ? r.click_at_ms : null,
    annotation: text
      ? {
          text,
          kind: r.follow ? 'label' : 'answer',
          x: normX,
          y: normY,
          region: 'top',
        }
      : null,
  };
}

export function readDeepDivePreviewFromSearch(search: string): DeepDiveOverlayPayload | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const preview = params.get('dd_preview');
  const text = params.get('dd_text') || '';
  const hasAny =
    preview !== null ||
    params.has('dd_text') ||
    params.has('dd_kind') ||
    params.has('dd_orb') ||
    params.has('dd_pulse') ||
    params.has('dd_status');
  if (!hasAny || preview === 'clear' || preview === 'none') return null;

  const orbParam = params.get('dd_orb');
  const pulseParam = params.get('dd_pulse');
  const statusParam = params.get('dd_status')?.trim() || null;
  const kind = toKind(
    params.get('dd_kind') || (preview && VALID_KINDS.has(preview as OverlayAnnotationKind) ? preview : undefined),
    text ? 'answer' : 'label',
  );
  const region = toRegion(params.get('dd_region'));
  const x = parseFiniteNum(params.get('dd_x'));
  const y = parseFiniteNum(params.get('dd_y'));
  const w = parseFiniteNum(params.get('dd_w'));
  const h = parseFiniteNum(params.get('dd_h'));
  const explicitClickAt = parseFiniteNum(params.get('dd_click_at_ms'));
  const pulse = pulseParam === '1' || pulseParam === 'true' || preview === 'pulse';
  const orb =
    orbParam === '1' ||
    orbParam === 'true' ||
    preview === 'orb' ||
    pulse ||
    Boolean(statusParam && orbParam !== '0' && orbParam !== 'false');
  const orbState = toOrbState(params.get('dd_orb_state') || (orb ? 'action' : 'idle'));

  const annotation: DeepDiveAnnotation | null =
    text || kind === 'box' || kind === 'line'
      ? {
          text,
          kind,
          x: x ?? (kind === 'box' || kind === 'line' ? 320 : 500),
          y: y ?? (kind === 'box' || kind === 'line' ? 360 : 120),
          w: w ?? (kind === 'box' ? 220 : kind === 'line' ? 180 : undefined),
          h: h ?? (kind === 'box' ? 90 : kind === 'line' ? 4 : undefined),
          region,
        }
      : null;

  return {
    id: preview || 'preview',
    text,
    x: x ?? 500,
    y: y ?? (kind === 'answer' ? 56 : 180),
    orb,
    orb_state: orbState,
    status_label: statusParam,
    pulse,
    click_at_ms: explicitClickAt ?? (pulse ? Date.now() : null),
    region,
    annotation,
  };
}

function resolveAnnotationGeometry(
  ann: DeepDiveAnnotation,
  payload: DeepDiveOverlayPayload,
  monitor?: MonitorBounds,
) {
  const isPhysical = Boolean(ann.physical && monitor);
  const toNormPoint = (px: number, py: number) =>
    isPhysical && monitor ? physicalToMonitorNorm({ x: px, y: py }, monitor) : { x: px, y: py };

  const rawX = ann.x ?? (Array.isArray(ann.anchor) ? ann.anchor[0] : undefined) ?? payload.x ?? (payload.xy ? payload.xy[0] * 10 : undefined);
  const rawY = ann.y ?? (Array.isArray(ann.anchor) ? ann.anchor[1] : undefined) ?? payload.y ?? (payload.xy ? payload.xy[1] * 10 : undefined);
  const pt = rawX !== undefined && rawY !== undefined ? toNormPoint(rawX, rawY) : { x: 500, y: 120 };

  let rect: { x: number; y: number; w: number; h: number } | null = null;
  if (ann.w !== undefined && ann.h !== undefined) {
    if (isPhysical && monitor) {
      const originPt = physicalToMonitorNorm({ x: rawX ?? 0, y: rawY ?? 0 }, monitor);
      rect = {
        x: originPt.x,
        y: originPt.y,
        w: (ann.w * 1000) / Math.max(1, monitor.width),
        h: (ann.h * 1000) / Math.max(1, monitor.height),
      };
    } else {
      rect = { x: pt.x, y: pt.y, w: ann.w, h: ann.h };
    }
  } else if (Array.isArray(ann.rect) && ann.rect.length === 4) {
    const [rx, ry, rw, rh] = ann.rect;
    if (isPhysical && monitor) {
      const originPt = physicalToMonitorNorm({ x: rx, y: ry }, monitor);
      rect = {
        x: originPt.x,
        y: originPt.y,
        w: (rw * 1000) / Math.max(1, monitor.width),
        h: (rh * 1000) / Math.max(1, monitor.height),
      };
    } else {
      rect = { x: rx, y: ry, w: rw, h: rh };
    }
  }

  return {
    point: pt,
    rect,
    hasExplicitAnchor:
      ann.x !== undefined ||
      ann.y !== undefined ||
      Array.isArray(ann.anchor) ||
      rect !== null,
  };
}

export interface DeepDiveOverlayProps {
  initialPayload?: DeepDiveOverlayPayload | null;
  viewport?: { width: number; height: number; scaleFactor?: number };
  nowMs?: number;
}

export const DeepDiveOverlay: React.FC<DeepDiveOverlayProps> = ({
  initialPayload,
  viewport,
  nowMs,
}) => {
  const [payload, setPayload] = useState<DeepDiveOverlayPayload | null>(() => {
    if (initialPayload !== undefined) return initialPayload;
    if (typeof window !== 'undefined') return readDeepDivePreviewFromSearch(window.location.search);
    return null;
  });
  const [clock, setClock] = useState<number>(() => nowMs ?? Date.now());
  const [dims, setDims] = useState(() => {
    if (viewport) return toLogicalViewport(viewport.width, viewport.height, viewport.scaleFactor ?? 1);
    if (typeof window !== 'undefined') {
      return { width: window.innerWidth || 1280, height: window.innerHeight || 720 };
    }
    return { width: 1280, height: 720 };
  });
  const receivedStructuredRef = useRef(false);

  useEffect(() => {
    if (viewport) {
      setDims(toLogicalViewport(viewport.width, viewport.height, viewport.scaleFactor ?? 1));
      return;
    }
    if (typeof window === 'undefined') return;
    const onResize = () => setDims({ width: window.innerWidth || 1280, height: window.innerHeight || 720 });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [viewport]);

  useEffect(() => {
    if (initialPayload !== undefined) {
      setPayload(initialPayload);
      return;
    }
    let alive = true;
    let offOverlay: (() => void) | undefined;
    let offInk: (() => void) | undefined;

    (async () => {
      try {
        offOverlay = await listen<DeepDiveOverlayPayload | null>('deepdive-overlay', (e) => {
          if (!alive) return;
          receivedStructuredRef.current = Boolean(e.payload);
          setClock(Date.now());
          setPayload(e.payload ?? null);
        });
        if (!alive) {
          offOverlay();
          return;
        }
        offInk = await listen<unknown>('deepdive-ink', (e) => {
          if (!alive) return;
          if (!e.payload) {
            receivedStructuredRef.current = false;
            setPayload(null);
            return;
          }
          if (receivedStructuredRef.current) return;
          setClock(Date.now());
          setPayload(parseLegacyInkPayload(e.payload));
        });
        if (!alive) offInk();
      } catch {
        // Non-Tauri browser preview
      }
    })();

    const onMessage = (e: MessageEvent) => {
      if (!e.data || e.data.type !== 'deepdive-overlay') return;
      receivedStructuredRef.current = Boolean(e.data.payload);
      setClock(Date.now());
      setPayload((e.data.payload as DeepDiveOverlayPayload | null) ?? null);
    };
    window.addEventListener('message', onMessage);

    return () => {
      alive = false;
      offOverlay?.();
      offInk?.();
      window.removeEventListener('message', onMessage);
    };
  }, [initialPayload]);

  const effectiveNow = nowMs ?? clock;
  const clickAtMs = payload?.click_at_ms ?? null;
  const showPulse = isFreshClickPulse(clickAtMs, effectiveNow, 650);

  useEffect(() => {
    if (nowMs !== undefined) return;
    if (typeof clickAtMs !== 'number' || clickAtMs <= 0) return;
    const remaining = 650 - (Date.now() - clickAtMs);
    if (remaining <= 0) return;
    const id = window.setTimeout(() => setClock(Date.now()), remaining + 20);
    return () => window.clearTimeout(id);
  }, [clickAtMs, nowMs]);

  const view = useMemo(() => {
    if (!payload) return null;
    const vw = Math.max(1, dims.width);
    const vh = Math.max(1, dims.height);
    const text = sanitizeDeepDiveDisplayText(payload.annotation?.text ?? payload.text ?? '');
    const orbState = toOrbState(payload.orb_state);
    const showOrb = Boolean(payload.orb || payload.follow || showPulse);
    const statusLabel = showOrb
      ? resolveOrbStatusLabel(orbState, '', '', payload.status_label)
      : '';

    const ann: DeepDiveAnnotation | null = payload.annotation
      ? { ...payload.annotation, text }
      : text
        ? {
            text,
            kind: 'answer',
            region: payload.region ?? 'top',
          }
        : null;

    const orbNormX = payload.x ?? (payload.xy ? payload.xy[0] * 10 : 500);
    const orbNormY =
      payload.y ?? (payload.xy ? payload.xy[1] * 10 : toKind(ann?.kind, 'answer') === 'answer' ? 56 : 120);
    const orbSize = 42;
    const pillPadX = statusLabel ? Math.min(48, Math.floor(vw / 4)) : 8;
    const orbX = inside(normToPxX(orbNormX, vw) - orbSize / 2, vw - orbSize, pillPadX);
    let orbY = inside(normToPxY(orbNormY, vh) - orbSize / 2, vh - orbSize, 8);
    if (toKind(ann?.kind, 'answer') === 'answer' && toRegion(ann?.region ?? payload.region) === 'top') {
      const topClearance = 106;
      const pillReserve = statusLabel ? 30 : 12;
      const topClearY = topClearance - orbSize - pillReserve;
      const hasExplicitCoord =
        ann?.x !== undefined || ann?.y !== undefined || Array.isArray(ann?.anchor);
      if (!hasExplicitCoord && orbY + orbSize + pillReserve > topClearance) {
        orbY = Math.max(8, topClearY);
      }
    }

    return {
      vw,
      vh,
      text,
      orbState,
      statusLabel,
      showOrb,
      orbSize,
      orbX,
      orbY,
      ann,
    };
  }, [payload, dims, showPulse]);

  if (!payload || !view) return null;

  const { vw, vh, orbState, statusLabel, showOrb, orbSize, orbX, orbY, ann } = view;
  const annText = sanitizeDeepDiveDisplayText(ann?.text ?? '');
  const hasVisibleMark = Boolean(ann && (annText || ann.kind === 'box' || ann.kind === 'line'));
  if (!showOrb && !hasVisibleMark) return null;

  const kind = toKind(ann?.kind, 'answer');
  const region = toRegion(ann?.region ?? payload.region);
  const geom = ann ? resolveAnnotationGeometry(ann, payload, payload.monitor) : null;

  let renderedMark: React.ReactNode = null;
  if (hasVisibleMark && ann && geom) {
    if (kind === 'box' && geom.rect) {
      const box = computeBoxRect(geom.rect, vw, vh, 10, 4);
      const captionSize = estimateTextBox(annText, Math.min(360, vw - 32), 14);
      const caption = annText ? computeCaptionLayout(box, captionSize, vw, vh, 12, 8) : null;
      renderedMark = (
        <>
          <div
            className="dd-mark dd-mark-box"
            data-testid="dd-annotation-box"
            data-annotation-kind="box"
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
          />
          {caption && (
            <div
              className="dd-mark dd-floating-answer dd-mark-anchor-caption"
              data-testid="dd-annotation-text"
              data-annotation-kind="box"
              dir="auto"
              style={{ left: caption.left, top: caption.top, maxWidth: Math.min(360, vw - 32) }}
            >
              {annText}
            </div>
          )}
        </>
      );
    } else if (kind === 'line' && geom.rect) {
      const line = computeLineRect(geom.rect, vw, vh);
      const captionSize = estimateTextBox(annText, Math.min(360, vw - 32), 14);
      const caption = annText ? computeCaptionLayout(line, captionSize, vw, vh, 12, 8) : null;
      const svgW = Math.max(4, Math.abs(line.width));
      const svgH = Math.max(4, Math.abs(line.height));
      renderedMark = (
        <>
          <div
            className="dd-mark dd-mark-line"
            data-testid="dd-annotation-line"
            data-annotation-kind="line"
            style={{ left: line.left, top: line.top, width: svgW, height: svgH }}
          >
            <svg width={svgW} height={svgH} aria-hidden="true">
              <line x1={0} y1={0} x2={line.width} y2={line.height} />
            </svg>
          </div>
          {caption && (
            <div
              className="dd-mark dd-floating-answer dd-mark-anchor-caption"
              data-testid="dd-annotation-text"
              data-annotation-kind="line"
              dir="auto"
              style={{ left: caption.left, top: caption.top, maxWidth: Math.min(360, vw - 32) }}
            >
              {annText}
            </div>
          )}
        </>
      );
    } else if (kind === 'label' && annText) {
      const measured = estimateTextBox(annText, Math.min(420, vw - 32), 14);
      const layout = computeLabelLayout(geom.point, annText, vw, vh, measured, {
        offset: showOrb ? (statusLabel ? 56 : 38) : 34,
        pad: 10,
      });
      renderedMark = (
        <div
          className="dd-mark dd-mark-label"
          data-testid="dd-annotation-label"
          data-annotation-kind="label"
          data-below={layout.below ? 'true' : 'false'}
          style={{ left: layout.left, top: layout.top }}
        >
          <span
            className="dd-floating-label"
            data-testid="dd-annotation-text"
            dir={layout.dir}
            style={{ maxWidth: Math.min(420, vw - 32) }}
          >
            {annText}
          </span>
        </div>
      );
    } else if (annText) {
      const maxW = Math.min(480, Math.max(160, vw - 32));
      const measured = estimateTextBox(annText, maxW, 17);
      const placed = computeTargetlessRegion(region, vw, vh, measured, {
        orbClearance: 106,
        pad: 16,
        maxWidth: maxW,
        bottomClearance: 32,
      });
      renderedMark = (
        <div
          className="dd-mark dd-floating-answer"
          data-testid="dd-annotation-answer"
          data-annotation-kind="answer"
          data-region={placed.region}
          dir="auto"
          style={{ left: placed.left, top: placed.top, maxWidth: placed.maxWidth }}
        >
          {annText}
        </div>
      );
    }
  }

  return (
    <div
      className="dd-overlay-root"
      data-testid="deepdive-overlay-root"
      aria-hidden="true"
      style={{ pointerEvents: 'none' }}
    >
      {renderedMark}
      {showOrb && (
        <div
          className={`dd-orb-pointer ${showPulse ? 'dd-orb-tap is-tap' : ''}`}
          data-testid="deepdive-overlay-orb"
          data-orb-state={orbState}
          data-click-at-ms={showPulse && clickAtMs ? String(clickAtMs) : undefined}
          style={{
            width: orbSize,
            height: orbSize,
            transform: `translate3d(${orbX}px, ${orbY}px, 0)`,
            transition: 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
            pointerEvents: 'none',
          }}
        >
          {orbState === 'listening' && (
            <>
              <span
                className="dd-orb-wave"
                data-testid="deepdive-orb-wave"
                aria-hidden="true"
              />
              <span
                className="dd-orb-wave is-delay"
                aria-hidden="true"
              />
            </>
          )}
          <SkydiveEmblem size={orbSize} active animated={orbState !== 'idle'} state={orbState} />
          {statusLabel && (
            <span
              className="dd-orb-pill dd-overlay-orb-pill"
              data-testid="deepdive-overlay-orb-pill"
              data-orb-state={orbState}
              data-status={statusLabel}
            >
              {statusLabel}
            </span>
          )}
          {showPulse && clickAtMs !== null && (
            <>
              <span
                key={clickAtMs}
                className="dd-orb-pulse-ring"
                data-testid="deepdive-orb-pulse"
                aria-hidden="true"
              />
              <span
                key={`${clickAtMs}-2`}
                className="dd-orb-pulse-ring is-secondary"
                aria-hidden="true"
              />
            </>
          )}
        </div>
      )}
    </div>
  );
};

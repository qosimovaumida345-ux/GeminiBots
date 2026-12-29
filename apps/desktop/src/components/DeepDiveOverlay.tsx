import React, { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { SkydiveEmblem } from './SkydiveEmblem';
import {
  computeBoxRect,
  computeCaptionLayout,
  computeLabelLayout,
  computeTargetlessRegion,
  computeVectorSegment,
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
import { playAgentClickSfx } from '../lib/overlaySfx';
import '../styles/openskyOverlay.css';
import '../styles/deepDive.css';

const VALID_REGIONS = new Set<OverlayRegion>(['top', 'middle', 'bottom', 'left', 'right']);
const VALID_KINDS = new Set<OverlayAnnotationKind>([
  'answer',
  'label',
  'box',
  'circle',
  'line',
  'arrow',
  'pointer',
]);
const GEOMETRIC_KINDS = new Set<OverlayAnnotationKind>(['box', 'circle', 'line', 'arrow', 'pointer']);
const VALID_ORB_STATES = new Set<OrbState>(['idle', 'listening', 'model', 'action']);
const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\([\d.,\s%]+\)|[a-zA-Z]{3,20})$/;

// Plump, G1-smooth rounded Skydive pointer (no sharp corners, no skinny tail).
// Top-left rounded nose outer stroke sits directly on SVG (0, 0) = click hotspot.
const SKYDIVE_AGENT_CURSOR_PATH =
  'M 1.3 7.5 C -0.2 3.1 2.8 -0.4 7.2 1.2 L 22.6 6.8 C 27.0 8.4 26.8 13.6 22.2 14.9 C 18.4 16.0 15.8 18.8 14.6 22.8 C 13.3 27.3 8.1 27.4 6.6 23.0 Z';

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

function toSafeColor(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

function parseFiniteNum(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function toFiniteOptional(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function normalizePreviewMark(raw: unknown): DeepDiveAnnotation | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = toKind(typeof r.kind === 'string' ? r.kind : undefined, 'label');
  const text = sanitizeDeepDiveDisplayText(typeof r.text === 'string' ? r.text : '');
  const x = toFiniteOptional(r.x);
  const y = toFiniteOptional(r.y);
  const x2 = toFiniteOptional(r.x2);
  const y2 = toFiniteOptional(r.y2);
  const w = toFiniteOptional(r.w);
  const h = toFiniteOptional(r.h);
  const rect =
    Array.isArray(r.rect) &&
    r.rect.length === 4 &&
    r.rect.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? ([r.rect[0], r.rect[1], r.rect[2], r.rect[3]] as [number, number, number, number])
      : undefined;
  const anchor =
    Array.isArray(r.anchor) &&
    r.anchor.length === 2 &&
    r.anchor.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? ([r.anchor[0], r.anchor[1]] as [number, number])
      : undefined;
  const color = toSafeColor(typeof r.color === 'string' ? r.color : undefined);
  const region = typeof r.region === 'string' ? toRegion(r.region) : undefined;
  if (!text && !GEOMETRIC_KINDS.has(kind)) return null;
  return {
    text,
    kind,
    x,
    y,
    x2,
    y2,
    w,
    h,
    rect,
    anchor,
    color,
    region,
  };
}

const SKYDIVE_DEMO_MARKS: DeepDiveAnnotation[] = [
  {
    kind: 'answer',
    text: 'DeepDive ko‘p belgili ko‘rsatma tayyor — barcha elementlar belgilandi.',
    region: 'top',
  },
  {
    kind: 'box',
    x: 90,
    y: 250,
    w: 220,
    h: 115,
    text: 'Asosiy oyna',
  },
  {
    kind: 'circle',
    x: 455,
    y: 280,
    w: 115,
    h: 115,
    text: 'Tanlash',
  },
  {
    kind: 'arrow',
    x: 785,
    y: 495,
    x2: 575,
    y2: 345,
    text: 'Shu yerga bosing',
  },
  {
    kind: 'line',
    x: 730,
    y: 265,
    x2: 915,
    y2: 200,
    text: 'Bog‘lanish chizig‘i',
  },
  {
    kind: 'pointer',
    x: 200,
    y: 665,
    text: 'Boshlash nuqtasi',
  },
  {
    kind: 'label',
    x: 495,
    y: 745,
    text: 'Mana shu tugma',
  },
];

/**
 * Build a smooth quadratic Bezier SVG path arcing cleanly from (x1, y1) to (x2, y2)
 * so arrows bow gracefully like Kai's approved "Open Display" reference cue.
 */
export function computeCurvedArrowPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { d: string; cx: number; cy: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1) {
    return { d: `M ${x1} ${y1} Q ${x1} ${y1} ${x2} ${y2}`, cx: x1, cy: y1 };
  }
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  // Prefer upward arch (negative SVG Y normal) so arrows stay legible above target labels.
  let nx = -dy / len;
  let ny = dx / len;
  if (ny > 0.01 || (Math.abs(ny) <= 0.01 && nx < 0)) {
    nx = -nx;
    ny = -ny;
  }
  const bend = Math.min(48, Math.max(14, len * 0.22));
  const cx = Math.round((mx + nx * bend) * 10) / 10;
  const cy = Math.round((my + ny * bend) * 10) / 10;
  return { d: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`, cx, cy };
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
  const marksRaw = params.get('dd_marks');
  const text = params.get('dd_text') || '';
  const hasAny =
    preview !== null ||
    marksRaw !== null ||
    params.has('dd_text') ||
    params.has('dd_kind') ||
    params.has('dd_orb') ||
    params.has('dd_pulse') ||
    params.has('dd_status');
  if (!hasAny || preview === 'clear' || preview === 'none') return null;

  if (preview === 'skydive_demo') {
    const pulseParam = params.get('dd_pulse');
    const pulse = pulseParam === '1' || pulseParam === 'true';
    return {
      id: 'skydive_demo',
      text: SKYDIVE_DEMO_MARKS[0].text,
      x: parseFiniteNum(params.get('dd_x')) ?? 500,
      y: parseFiniteNum(params.get('dd_y')) ?? 56,
      orb: params.get('dd_orb') !== '0' && params.get('dd_orb') !== 'false',
      orb_state: toOrbState(params.get('dd_orb_state') || 'action'),
      status_label: params.get('dd_status')?.trim() || 'Working',
      pulse,
      click_at_ms: pulse ? (parseFiniteNum(params.get('dd_click_at_ms')) ?? Date.now()) : null,
      region: 'top',
      annotation: SKYDIVE_DEMO_MARKS[0],
      annotations: SKYDIVE_DEMO_MARKS.map((m) => ({ ...m })),
    };
  }

  if (preview === 'agent_pointer') {
    const pulseParam = params.get('dd_pulse');
    const pulse = pulseParam === '1' || pulseParam === 'true';
    return {
      id: 'agent_pointer',
      text: '',
      x: parseFiniteNum(params.get('dd_x')) ?? 560,
      y: parseFiniteNum(params.get('dd_y')) ?? 420,
      orb: true,
      follow: true,
      orb_state: 'action',
      status_label: 'Working',
      pulse,
      click_at_ms: pulse ? (parseFiniteNum(params.get('dd_click_at_ms')) ?? Date.now()) : null,
    };
  }

  let parsedMarks: DeepDiveAnnotation[] | undefined;
  if (marksRaw) {
    try {
      const parsed: unknown = JSON.parse(marksRaw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const normalized = list
        .map((item) => normalizePreviewMark(item))
        .filter((item): item is DeepDiveAnnotation => item !== null);
      if (normalized.length > 0) {
        parsedMarks = normalized;
      }
    } catch {
      // Ignore malformed preview JSON
    }
  }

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
  const x2 = parseFiniteNum(params.get('dd_x2'));
  const y2 = parseFiniteNum(params.get('dd_y2'));
  const w = parseFiniteNum(params.get('dd_w'));
  const h = parseFiniteNum(params.get('dd_h'));
  const color = toSafeColor(params.get('dd_color'));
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
    parsedMarks && parsedMarks.length > 0
      ? parsedMarks[0]
      : text || GEOMETRIC_KINDS.has(kind)
        ? {
            text,
            kind,
            x: x ?? (kind === 'box' || kind === 'circle' || kind === 'line' || kind === 'arrow' ? 320 : 500),
            y: y ?? (kind === 'box' || kind === 'circle' || kind === 'line' || kind === 'arrow' ? 360 : kind === 'pointer' ? 480 : 120),
            x2: x2 ?? (kind === 'line' || kind === 'arrow' ? (w !== undefined ? (x ?? 320) + w : 520) : undefined),
            y2: y2 ?? (kind === 'line' || kind === 'arrow' ? (h !== undefined ? (y ?? 360) + h : 300) : undefined),
            w: w ?? (kind === 'box' || kind === 'circle' ? 180 : kind === 'line' || kind === 'arrow' ? 180 : undefined),
            h: h ?? (kind === 'box' ? 90 : kind === 'circle' ? 120 : kind === 'line' || kind === 'arrow' ? 4 : undefined),
            color,
            region,
          }
        : null;

  return {
    id: preview || 'preview',
    text: text || annotation?.text || '',
    x: x ?? 500,
    y: y ?? (kind === 'answer' ? 56 : 180),
    orb,
    orb_state: orbState,
    status_label: statusParam,
    pulse,
    click_at_ms: explicitClickAt ?? (pulse ? Date.now() : null),
    region,
    annotation,
    annotations: parsedMarks ?? (annotation ? [annotation] : undefined),
  };
}

function resolveAnnotationGeometry(
  ann: DeepDiveAnnotation,
  payload: DeepDiveOverlayPayload,
  monitor?: MonitorBounds,
  allowPayloadFallback = true,
) {
  const isPhysical = Boolean(ann.physical && monitor);
  const toNormPoint = (px: number, py: number) =>
    isPhysical && monitor ? physicalToMonitorNorm({ x: px, y: py }, monitor) : { x: px, y: py };

  const rawX =
    ann.x ??
    (Array.isArray(ann.anchor) ? ann.anchor[0] : undefined) ??
    (Array.isArray(ann.rect) && ann.rect.length === 4 ? ann.rect[0] : undefined) ??
    (allowPayloadFallback ? (payload.x ?? (payload.xy ? payload.xy[0] * 10 : undefined)) : undefined);
  const rawY =
    ann.y ??
    (Array.isArray(ann.anchor) ? ann.anchor[1] : undefined) ??
    (Array.isArray(ann.rect) && ann.rect.length === 4 ? ann.rect[1] : undefined) ??
    (allowPayloadFallback ? (payload.y ?? (payload.xy ? payload.xy[1] * 10 : undefined)) : undefined);
  const pt = rawX !== undefined && rawY !== undefined ? toNormPoint(rawX, rawY) : { x: 500, y: 120 };

  let endPoint: { x: number; y: number } | null = null;
  if (ann.x2 !== undefined && ann.y2 !== undefined) {
    endPoint = toNormPoint(ann.x2, ann.y2);
  } else if (ann.w !== undefined || ann.h !== undefined) {
    const dw = isPhysical && monitor ? ((ann.w ?? 0) * 1000) / Math.max(1, monitor.width) : (ann.w ?? 0);
    const dh = isPhysical && monitor ? ((ann.h ?? 0) * 1000) / Math.max(1, monitor.height) : (ann.h ?? 0);
    endPoint = { x: pt.x + dw, y: pt.y + dh };
  } else if (Array.isArray(ann.rect) && ann.rect.length === 4) {
    const [rx, ry, rw, rh] = ann.rect;
    const startPt = toNormPoint(rx, ry);
    const dw = isPhysical && monitor ? (rw * 1000) / Math.max(1, monitor.width) : rw;
    const dh = isPhysical && monitor ? (rh * 1000) / Math.max(1, monitor.height) : rh;
    endPoint = { x: startPt.x + dw, y: startPt.y + dh };
  }

  let rect: { x: number; y: number; w: number; h: number } | null = null;
  if (ann.w !== undefined && ann.h !== undefined) {
    if (isPhysical && monitor) {
      const originPt = physicalToMonitorNorm({ x: rawX ?? 0, y: rawY ?? 0 }, monitor);
      const nw = (ann.w * 1000) / Math.max(1, monitor.width);
      const nh = (ann.h * 1000) / Math.max(1, monitor.height);
      rect = {
        x: nw < 0 ? originPt.x + nw : originPt.x,
        y: nh < 0 ? originPt.y + nh : originPt.y,
        w: Math.abs(nw),
        h: Math.abs(nh),
      };
    } else {
      rect = {
        x: ann.w < 0 ? pt.x + ann.w : pt.x,
        y: ann.h < 0 ? pt.y + ann.h : pt.y,
        w: Math.abs(ann.w),
        h: Math.abs(ann.h),
      };
    }
  } else if (ann.x2 !== undefined && ann.y2 !== undefined && endPoint) {
    const minX = Math.min(pt.x, endPoint.x);
    const minY = Math.min(pt.y, endPoint.y);
    rect = {
      x: minX,
      y: minY,
      w: Math.abs(endPoint.x - pt.x),
      h: Math.abs(endPoint.y - pt.y),
    };
  } else if (Array.isArray(ann.rect) && ann.rect.length === 4) {
    const [rx, ry, rw, rh] = ann.rect;
    if (isPhysical && monitor) {
      const originPt = physicalToMonitorNorm({ x: rx, y: ry }, monitor);
      const nw = (rw * 1000) / Math.max(1, monitor.width);
      const nh = (rh * 1000) / Math.max(1, monitor.height);
      rect = {
        x: nw < 0 ? originPt.x + nw : originPt.x,
        y: nh < 0 ? originPt.y + nh : originPt.y,
        w: Math.abs(nw),
        h: Math.abs(nh),
      };
    } else {
      rect = {
        x: rw < 0 ? rx + rw : rx,
        y: rh < 0 ? ry + rh : ry,
        w: Math.abs(rw),
        h: Math.abs(rh),
      };
    }
  }

  return {
    point: pt,
    endPoint,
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
  const lastSfxClickRef = useRef<number>(0);

  useEffect(() => {
    if (nowMs !== undefined || !showPulse || typeof clickAtMs !== 'number' || clickAtMs <= 0) return;
    if (typeof window !== 'undefined') {
      const qs = new URLSearchParams(window.location.search);
      if (qs.has('demo') || qs.has('showcase')) return;
    }
    if (lastSfxClickRef.current === clickAtMs) return;
    lastSfxClickRef.current = clickAtMs;
    playAgentClickSfx('click');
  }, [clickAtMs, nowMs, showPulse]);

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
    const fallbackText = sanitizeDeepDiveDisplayText(payload.annotation?.text ?? payload.text ?? '');
    const rawHeard = sanitizeDeepDiveDisplayText(payload.heard_text ?? '');
    const heardLabel = rawHeard
      ? (/^(?:Siz|You|Вы):\s/i.test(rawHeard) ? rawHeard : `Siz: ${rawHeard}`)
      : '';
    const orbState = toOrbState(payload.orb_state);
    const showOrb = Boolean(payload.orb || payload.follow || showPulse);
    const statusLabel = showOrb
      ? resolveOrbStatusLabel(orbState, '', '', payload.status_label)
      : '';

    const rawList: DeepDiveAnnotation[] =
      Array.isArray(payload.annotations) && payload.annotations.length > 0
        ? payload.annotations
        : payload.annotation
          ? [payload.annotation]
          : fallbackText
            ? [
                {
                  text: fallbackText,
                  kind: 'answer',
                  region: payload.region ?? 'top',
                },
              ]
            : [];

    const marks = rawList
      .map((item) => ({
        ...item,
        text: sanitizeDeepDiveDisplayText(item.text ?? ''),
      }))
      .filter((item) => {
        const k = toKind(item.kind, 'answer');
        return Boolean(item.text || GEOMETRIC_KINDS.has(k));
      });

    const primaryAnn = marks[0] ?? null;
    const primaryKind = toKind(primaryAnn?.kind, 'answer');
    const hasTopAnswer = marks.some(
      (m) => toKind(m.kind, 'answer') === 'answer' && toRegion(m.region ?? payload.region) === 'top',
    );

    const orbNormX = payload.x ?? (payload.xy ? payload.xy[0] * 10 : 500);
    const orbNormY =
      payload.y ?? (payload.xy ? payload.xy[1] * 10 : primaryKind === 'answer' || hasTopAnswer ? 56 : 120);
    // The arrow's tip stays on the actual pixel even at monitor edges.
    // Only the artwork flips. The status pill's layout must never move the tip.
    const hotspotX = Math.min(vw - 1, Math.max(0, normToPxX(orbNormX, vw)));
    const hotspotY = Math.min(vh - 1, Math.max(0, normToPxY(orbNormY, vh)));
    const orbSize = 42;
    const pillPadX = statusLabel ? Math.min(48, Math.floor(vw / 4)) : 8;
    const orbX = inside(normToPxX(orbNormX, vw) - orbSize / 2, vw - orbSize, pillPadX);
    let orbY = inside(normToPxY(orbNormY, vh) - orbSize / 2, vh - orbSize, 8);
    if (hasTopAnswer) {
      const topClearance = 106;
      const pillReserve = statusLabel ? 30 : 12;
      const topClearY = topClearance - orbSize - pillReserve;
      const firstTopAnswer = marks.find(
        (m) => toKind(m.kind, 'answer') === 'answer' && toRegion(m.region ?? payload.region) === 'top',
      );
      const hasExplicitCoord =
        firstTopAnswer?.x !== undefined ||
        firstTopAnswer?.y !== undefined ||
        Array.isArray(firstTopAnswer?.anchor);
      if (!hasExplicitCoord && orbY + orbSize + pillReserve > topClearance) {
        orbY = Math.max(8, topClearY);
      }
    }

    return {
      vw,
      vh,
      orbState,
      statusLabel,
      heardLabel,
      showOrb,
      hotspotX, hotspotY,
      orbSize,
      orbX,
      orbY,
      marks,
    };
  }, [payload, dims, showPulse]);

  if (!payload || !view) return null;

  const { vw, vh, orbState, statusLabel, heardLabel, showOrb, hotspotX, hotspotY, orbSize, orbX, orbY, marks } = view;
  const hasVisibleMarks = marks.length > 0;
  if (!showOrb && !hasVisibleMarks && !heardLabel) return null;

  const arrowDefs: Array<{ id: string; color: string; stroke: string }> = [];
  const svgElements: React.ReactNode[] = [];
  const domElements: React.ReactNode[] = [];
  const regionOffsets: Record<string, number> = {};
  const allowFallback = marks.length === 1;

  marks.forEach((ann, idx) => {
    const kind = toKind(ann.kind, 'answer');
    const annText = ann.text;
    const safeColor = toSafeColor(ann.color);
    const region = toRegion(ann.region ?? payload.region);
    const geom = resolveAnnotationGeometry(ann, payload, payload.monitor, allowFallback);
    const key = `${kind}-${idx}`;

    if (kind === 'box' && geom.rect) {
      const box = computeBoxRect(geom.rect, vw, vh, 10, 4);
      const captionSize = estimateTextBox(annText, Math.min(360, vw - 32), 14);
      const caption = annText ? computeCaptionLayout(box, captionSize, vw, vh, 12, 8) : null;
      const boxStyle: React.CSSProperties = {
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        ...(safeColor ? { borderColor: safeColor, boxShadow: `0 0 0 2px var(--dd-outline), 0 0 22px ${safeColor}` } : {}),
      };
      domElements.push(
        <React.Fragment key={key}>
          <div
            className="dd-mark dd-mark-box"
            data-testid="dd-annotation-box"
            data-annotation-kind="box"
            style={boxStyle}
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
        </React.Fragment>,
      );
    } else if (kind === 'circle') {
      const cx = geom.rect
        ? normToPxX(geom.rect.x + geom.rect.w / 2, vw)
        : normToPxX(geom.point.x, vw);
      const cy = geom.rect
        ? normToPxY(geom.rect.y + geom.rect.h / 2, vh)
        : normToPxY(geom.point.y, vh);
      const rx = geom.rect
        ? Math.max(12, normToPxX(geom.rect.w / 2, vw) + 6)
        : 44;
      const ry = geom.rect
        ? Math.max(12, normToPxY(geom.rect.h / 2, vh) + 6)
        : 44;
      svgElements.push(
        <g key={key} className="dd-svg-mark-group">
          <ellipse className="dd-svg-halo" cx={cx} cy={cy} rx={rx} ry={ry} pathLength={1} />
          <ellipse
            className="dd-svg-circle"
            data-testid="dd-annotation-circle"
            data-annotation-kind="circle"
            cx={cx}
            cy={cy}
            rx={rx}
            ry={ry}
            pathLength={1}
            style={safeColor ? { stroke: safeColor } : undefined}
          />
        </g>,
      );
      if (annText) {
        const captionSize = estimateTextBox(annText, Math.min(360, vw - 32), 14);
        const anchorRect = { left: cx - rx, top: cy - ry, width: rx * 2, height: ry * 2 };
        const caption = computeCaptionLayout(anchorRect, captionSize, vw, vh, 12, 8);
        domElements.push(
          <div
            key={`${key}-cap`}
            className="dd-mark dd-floating-answer dd-mark-anchor-caption"
            data-testid="dd-annotation-text"
            data-annotation-kind="circle"
            dir="auto"
            style={{ left: caption.left, top: caption.top, maxWidth: Math.min(360, vw - 32) }}
          >
            {annText}
          </div>,
        );
      }
    } else if (kind === 'line' || kind === 'arrow') {
      const endPt = geom.endPoint ?? { x: Math.min(1000, geom.point.x + 120), y: geom.point.y };
      const seg = computeVectorSegment(geom.point, endPt, vw, vh);
      const isArrow = kind === 'arrow';
      const markerId = isArrow ? `dd-arrow-head-${idx}` : '';
      if (isArrow) {
        arrowDefs.push({
          id: markerId,
          color: safeColor || '#10B981',
          stroke: safeColor || '#059669',
        });
        const curve = computeCurvedArrowPath(seg.x1, seg.y1, seg.x2, seg.y2);
        svgElements.push(
          <g key={key} className="dd-svg-mark-group">
            <path className="dd-svg-halo" d={curve.d} pathLength={1} />
            <path
              className="dd-svg-arrow"
              data-testid="dd-annotation-arrow"
              data-annotation-kind="arrow"
              d={curve.d}
              pathLength={1}
              markerEnd={`url(#${markerId})`}
              style={safeColor ? { stroke: safeColor } : undefined}
            />
          </g>,
        );
      } else {
        svgElements.push(
          <g key={key} className="dd-svg-mark-group">
            <line className="dd-svg-halo" x1={seg.x1} y1={seg.y1} x2={seg.x2} y2={seg.y2} pathLength={1} />
            <line
              className="dd-svg-line"
              data-testid="dd-annotation-line"
              data-annotation-kind="line"
              x1={seg.x1}
              y1={seg.y1}
              x2={seg.x2}
              y2={seg.y2}
              pathLength={1}
              style={safeColor ? { stroke: safeColor } : undefined}
            />
          </g>,
        );
      }
      if (annText) {
        const captionSize = estimateTextBox(annText, Math.min(360, vw - 32), 14);
        const caption = computeCaptionLayout(seg.bounds, captionSize, vw, vh, 12, 8);
        domElements.push(
          <div
            key={`${key}-cap`}
            className="dd-mark dd-floating-answer dd-mark-anchor-caption"
            data-testid="dd-annotation-text"
            data-annotation-kind={kind}
            dir="auto"
            style={{ left: caption.left, top: caption.top, maxWidth: Math.min(360, vw - 32) }}
          >
            {annText}
          </div>,
        );
      }
    } else if (kind === 'pointer') {
      const px = normToPxX(geom.point.x, vw);
      const py = normToPxY(geom.point.y, vh);
      const measured = annText ? estimateTextBox(annText, Math.min(320, vw - 32), 14) : null;
      const layout =
        annText && measured
          ? computeLabelLayout(geom.point, annText, vw, vh, measured, { offset: 28, pad: 10 })
          : null;
      domElements.push(
        <React.Fragment key={key}>
          <div
            className="dd-mark dd-mark-pointer"
            data-testid="dd-annotation-pointer"
            data-annotation-kind="pointer"
            style={{ left: px, top: py }}
          >
            <span
              className="dd-pointer-ring"
              style={safeColor ? { borderColor: safeColor } : undefined}
              aria-hidden="true"
            />
            <span
              className="dd-pointer-ring is-delay"
              style={safeColor ? { borderColor: safeColor } : undefined}
              aria-hidden="true"
            />
            <span
              className="dd-pointer-dot"
              style={safeColor ? { borderColor: safeColor } : undefined}
              aria-hidden="true"
            />
          </div>
          {layout && (
            <div
              className="dd-mark dd-floating-answer dd-mark-anchor-caption"
              data-testid="dd-annotation-text"
              data-annotation-kind="pointer"
              dir={layout.dir}
              style={{ left: layout.left, top: layout.top, maxWidth: Math.min(320, vw - 32) }}
            >
              {annText}
            </div>
          )}
        </React.Fragment>,
      );
    } else if (kind === 'label' && annText) {
      const measured = estimateTextBox(annText, Math.min(420, vw - 32), 14);
      const layout = computeLabelLayout(geom.point, annText, vw, vh, measured, {
        offset: showOrb ? (statusLabel ? 56 : 38) : 34,
        pad: 10,
      });
      domElements.push(
        <div
          key={key}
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
            style={{
              maxWidth: Math.min(420, vw - 32),
              ...(safeColor ? { color: safeColor } : {}),
            }}
          >
            {annText}
          </span>
        </div>,
      );
    } else if (annText) {
      const maxW = Math.min(480, Math.max(160, vw - 32));
      const measured = estimateTextBox(annText, maxW, 17);
      const stackOffset = regionOffsets[region] ?? 0;
      const placed = computeTargetlessRegion(region, vw, vh, measured, {
        orbClearance: 106,
        pad: 16,
        maxWidth: maxW,
        bottomClearance: 32,
      });
      const topPx = inside(placed.top + stackOffset, vh - measured.height, 16);
      regionOffsets[region] = stackOffset + measured.height + 10;
      domElements.push(
        <div
          key={key}
          className="dd-mark dd-floating-answer"
          data-testid="dd-annotation-answer"
          data-annotation-kind="answer"
          data-region={placed.region}
          dir="auto"
          style={{
            left: placed.left,
            top: topPx,
            maxWidth: placed.maxWidth,
            ...(safeColor ? { color: safeColor } : {}),
          }}
        >
          {annText}
        </div>,
      );
    }
  });

  return (
    <div
      className="dd-overlay-root"
      data-testid="deepdive-overlay-root"
      aria-hidden="true"
      style={{ pointerEvents: 'none' }}
    >
      {svgElements.length > 0 && (
        <svg
          className="dd-marks-svg"
          data-testid="dd-marks-svg"
          viewBox={`0 0 ${vw} ${vh}`}
          width={vw}
          height={vh}
          aria-hidden="true"
          style={{ pointerEvents: 'none' }}
        >
          {arrowDefs.length > 0 && (
            <defs>
              {arrowDefs.map((def) => (
                <marker
                  key={def.id}
                  id={def.id}
                  viewBox="0 0 12 12"
                  refX="8.8"
                  refY="6"
                  markerWidth="7.5"
                  markerHeight="7.5"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 1.8 2 L 10.2 6 L 1.8 10 L 3.8 6 Z"
                    fill={def.color}
                    stroke={def.stroke}
                    strokeWidth="0.9"
                    strokeLinejoin="round"
                  />
                </marker>
              ))}
            </defs>
          )}
          {svgElements}
        </svg>
      )}
      {domElements}
      {showOrb && payload?.follow && (
        <div
          className="dd-agent-pointer"
          data-testid="deepdive-agent-pointer"
          style={{ transform: `translate3d(${hotspotX}px,${hotspotY}px,0)` }}
        >
          {showPulse && (
            <>
              <span className="dd-agent-spotlight" key={`${clickAtMs}-spot`} aria-hidden="true" />
              <span className="dd-agent-press" key={clickAtMs} aria-hidden="true" />
              <span className="dd-agent-press is-secondary" key={`${clickAtMs}-outer`} aria-hidden="true" />
            </>
          )}
          <div style={{ transform: `scale(${hotspotX > vw - 36 ? -1 : 1},${hotspotY > vh - 36 ? -1 : 1})` }}>
            <svg
              className={showPulse ? 'is-pressed' : ''}
              width="34"
              height="34"
              viewBox="-4 -4 34 34"
              fill="none"
              aria-hidden="true"
            >
              <path
                d={SKYDIVE_AGENT_CURSOR_PATH}
                fill="#050608"
                stroke="#ffffff"
                strokeWidth="2.6"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </svg>
          </div>
        </div>
      )}
      {showOrb && !payload?.follow && (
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
          {heardLabel && (
            <span
              className={`dd-overlay-heard-pill ${statusLabel ? 'has-status' : ''}`}
              data-testid="deepdive-overlay-heard-text"
              dir="auto"
            >
              {heardLabel}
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
      {!showOrb && heardLabel && (
        <div
          className="dd-overlay-heard-pill is-standalone"
          data-testid="deepdive-overlay-heard-text"
          dir="auto"
          style={{ left: Math.round(vw / 2), top: 96 }}
        >
          {heardLabel}
        </div>
      )}
    </div>
  );
};

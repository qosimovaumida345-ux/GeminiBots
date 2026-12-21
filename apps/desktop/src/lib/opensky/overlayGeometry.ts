// Adapted from Opensky (https://github.com/saadkamal/opensky) @ 4a9ef71015c045ef5daf0ff4c9d138876aac53f6
// Copyright (c) 2026 Saad Kamal and Opensky contributors — MIT License
//
// NOTE: Opensky's mountain peak SVG logo/pointer is NOT ported.
// Gemini Minis renders its own single round blue DeepDive orb.

export const NORM_MAX = 1000;

export type NormPoint = {
  x: number;
  y: number;
};

export type NormRect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type PxPoint = {
  x: number;
  y: number;
};

export type PxRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type Size = {
  width: number;
  height: number;
};

export type MonitorBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
};

export type OverlayRegion = 'top' | 'middle' | 'bottom' | 'left' | 'right';

export type OrbState = 'idle' | 'listening' | 'model' | 'action';

export type OverlayAnnotationKind = 'label' | 'box' | 'circle' | 'line' | 'arrow' | 'pointer' | 'answer';

export type OverlayAnnotation = {
  id?: string;
  kind: OverlayAnnotationKind;
  text?: string;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  w?: number;
  h?: number;
  color?: string;
  region?: OverlayRegion;
  dir?: 'auto' | 'ltr' | 'rtl';
  ttl_ms?: number;
  created_at_ms?: number;
};

export type DeepDiveOverlayPayload = {
  id?: string;
  action_seq?: number;
  orb_state?: OrbState;
  orb?: NormPoint;
  follow?: boolean;
  pulse?: boolean;
  click_at_ms?: number;
  annotation?: OverlayAnnotation | null;
  annotations?: OverlayAnnotation[];
  monitor?: MonitorBounds;
  text?: string;
  kind?: OverlayAnnotationKind;
  region?: OverlayRegion;
};

export type LabelLayoutOptions = {
  offset?: number;
  pad?: number;
  monitor?: MonitorBounds;
  coordSpace?: 'norm' | 'physical';
};

export type LabelLayout = {
  left: number;
  top: number;
  anchorX: number;
  anchorY: number;
  below: boolean;
  dir: 'auto';
};

export type CaptionLayout = {
  left: number;
  top: number;
  dir: 'auto';
};

export type TargetlessLayoutOptions = {
  orbClearance?: number;
  pad?: number;
  maxWidth?: number;
  bottomClearance?: number;
};

export type TargetlessLayout = {
  left: number;
  top: number;
  maxWidth: number;
  region: OverlayRegion;
  dir: 'auto';
};

export function clampNorm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(NORM_MAX, value));
}

export function inside(value: number, max: number, pad = 8): number {
  if (!Number.isFinite(value)) return pad;
  const upper = Number.isFinite(max) ? max - pad : pad;
  return Math.max(pad, Math.min(value, upper));
}

export function normToPxX(x: number, vw: number): number {
  if (!Number.isFinite(vw) || vw <= 0) return 0;
  return (clampNorm(x) * vw) / NORM_MAX;
}

export function normToPxY(y: number, vh: number): number {
  if (!Number.isFinite(vh) || vh <= 0) return 0;
  return (clampNorm(y) * vh) / NORM_MAX;
}

export function pxToNormX(px: number, vw: number): number {
  if (!Number.isFinite(px) || !Number.isFinite(vw) || vw <= 0) return 0;
  return clampNorm((px * NORM_MAX) / vw);
}

export function pxToNormY(py: number, vh: number): number {
  if (!Number.isFinite(py) || !Number.isFinite(vh) || vh <= 0) return 0;
  return clampNorm((py * NORM_MAX) / vh);
}

/**
 * Convert global physical desktop coordinates to 0..1000 coordinates relative
 * to a specific monitor's origin and pixel dimensions.
 */
export function physicalToMonitorNorm(
  point: PxPoint,
  monitor: MonitorBounds,
): NormPoint {
  return {
    x: pxToNormX(point.x - monitor.x, monitor.width),
    y: pxToNormY(point.y - monitor.y, monitor.height),
  };
}

/**
 * Convert physical monitor dimensions to CSS logical viewport pixels for a
 * given DPI scale factor (e.g. 1.0 for 100%, 1.25 for 125%).
 */
export function toLogicalViewport(
  width: number,
  height: number,
  scaleFactor = 1,
): Size {
  const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    width: Math.max(0, width / scale),
    height: Math.max(0, height / scale),
  };
}

/**
 * Highlight box stands slightly outside its target (+10px padding) while
 * staying clamped at least 4px inside the viewport.
 */
export function computeBoxRect(
  rect: NormRect,
  vw: number,
  vh: number,
  padding = 10,
  edge = 4,
): PxRect {
  const x = normToPxX(rect.x, vw);
  const y = normToPxY(rect.y, vh);
  const w = normToPxX(rect.w, vw);
  const h = normToPxY(rect.h, vh);
  const left = Math.max(edge, x - padding);
  const top = Math.max(edge, y - padding);
  const right = Math.min(vw - edge, x + w + padding);
  const bottom = Math.min(vh - edge, y + h + padding);
  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function computeLineRect(
  rect: NormRect,
  vw: number,
  vh: number,
): PxRect {
  return {
    left: normToPxX(rect.x, vw),
    top: normToPxY(rect.y, vh),
    width: normToPxX(rect.w, vw),
    height: normToPxY(rect.h, vh),
  };
}

/**
 * Convert an arbitrary-direction normalized segment into viewport coordinates
 * plus a non-negative bounding rect suitable for caption placement (never clips negative dx/dy).
 */
export function computeVectorSegment(
  from: NormPoint,
  to: NormPoint,
  vw: number,
  vh: number,
): { x1: number; y1: number; x2: number; y2: number; bounds: PxRect } {
  const x1 = normToPxX(from.x, vw);
  const y1 = normToPxY(from.y, vh);
  const x2 = normToPxX(to.x, vw);
  const y2 = normToPxY(to.y, vh);
  return {
    x1,
    y1,
    x2,
    y2,
    bounds: {
      left: Math.min(x1, x2),
      top: Math.min(y1, y2),
      width: Math.abs(x2 - x1),
      height: Math.abs(y2 - y1),
    },
  };
}

/**
 * Place a floating label above a normalized target point, flipping below when
 * near the top edge, clamping cleanly within viewport bounds, and marking
 * `dir: 'auto'` so Uzbek Latin/Cyrillic and RTL scripts render naturally.
 *
 * `vw` and `vh` are CSS logical viewport pixels (for physical monitor bounds
 * with DPI scaling, convert first with `toLogicalViewport`). When `coordSpace`
 * is `'physical'` and `monitor` is supplied, `point` is mapped from global
 * physical desktop coordinates into monitor-local 0..1000 space first.
 */
export function computeLabelLayout(
  point: NormPoint | PxPoint,
  _text: string,
  vw: number,
  vh: number,
  measuredSize: Size,
  options: LabelLayoutOptions = {},
): LabelLayout {
  const offset = options.offset ?? 38;
  const pad = options.pad ?? 8;
  const normPoint =
    options.coordSpace === 'physical' && options.monitor
      ? physicalToMonitorNorm(point, options.monitor)
      : point;
  const anchorX = normToPxX(normPoint.x, vw);
  const anchorY = normToPxY(normPoint.y, vh);
  const w = Math.max(0, measuredSize.width);
  const h = Math.max(0, measuredSize.height);
  const below = anchorY < h + offset + pad && anchorY < vh / 2;
  const left = inside(anchorX - w / 2, vw - w, pad);
  const top = inside(
    below ? anchorY + offset : anchorY - offset - h,
    vh - h,
    pad,
  );
  return {
    left,
    top,
    anchorX,
    anchorY,
    below,
    dir: 'auto',
  };
}

/**
 * Position a caption under a box/line anchor, flipping above near the bottom
 * edge while remaining clamped inside the viewport.
 */
export function computeCaptionLayout(
  anchorRect: PxRect,
  captionSize: Size,
  vw: number,
  vh: number,
  gap = 12,
  pad = 8,
): CaptionLayout {
  const w = Math.max(0, captionSize.width);
  const h = Math.max(0, captionSize.height);
  const under = anchorRect.top + anchorRect.height + gap;
  const rawTop = under + h <= vh - pad ? under : anchorRect.top - gap - h;
  const rawLeft = anchorRect.left + (anchorRect.width - w) / 2;
  return {
    left: inside(rawLeft, vw - w, pad),
    top: inside(rawTop, vh - h, pad),
    dir: 'auto',
  };
}

/**
 * Place targetless model answers in the comfortable upper region below the top
 * round orb (or another explicit screen region) without clipping.
 */
export function computeTargetlessRegion(
  region: OverlayRegion,
  vw: number,
  vh: number,
  boxSize: Size,
  options: TargetlessLayoutOptions = {},
): TargetlessLayout {
  const pad = options.pad ?? 16;
  const orbClearance = options.orbClearance ?? 84;
  const bottomClearance = options.bottomClearance ?? Math.max(pad, 32);
  const maxWidthCap = options.maxWidth ?? 460;
  const maxWidth = Math.max(0, Math.min(maxWidthCap, vw - pad * 2));
  const effectiveW = Math.min(Math.max(0, boxSize.width), maxWidth);
  const effectiveH = Math.min(
    Math.max(0, boxSize.height),
    Math.max(0, vh - pad * 2),
  );

  let rawLeft = (vw - effectiveW) / 2;
  let rawTop = orbClearance;

  switch (region) {
    case 'top':
      rawLeft = (vw - effectiveW) / 2;
      rawTop = orbClearance;
      break;
    case 'middle':
      rawLeft = (vw - effectiveW) / 2;
      rawTop = Math.max(orbClearance, (vh - effectiveH) / 2);
      break;
    case 'bottom':
      rawLeft = (vw - effectiveW) / 2;
      rawTop = vh - effectiveH - bottomClearance;
      break;
    case 'left':
      rawLeft = pad;
      rawTop = Math.max(orbClearance, (vh - effectiveH) / 2);
      break;
    case 'right':
      rawLeft = vw - effectiveW - pad;
      rawTop = Math.max(orbClearance, (vh - effectiveH) / 2);
      break;
  }

  return {
    left: inside(rawLeft, vw - effectiveW, pad),
    top: inside(rawTop, vh - effectiveH, pad),
    maxWidth,
    region,
    dir: 'auto',
  };
}
